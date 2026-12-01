#!/usr/bin/env python3
"""
Self-contained marketplace backend for a static website.

Python 3.13 standard library only. Run with:  python server.py

Serves the static files in this folder and a JSON API under /api/.
"""

import base64
import hashlib
import hmac
import html
import json
import math
import mimetypes
import os
import re
import secrets
import sqlite3
import threading
import time
import uuid
from contextlib import contextmanager
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlencode, urlsplit

# ---------------------------------------------------------------------------
# Configuration
# ---------------------------------------------------------------------------

ROOT = Path(__file__).resolve().parent
DATA_DIR = ROOT / "data"
UPLOAD_DIR = ROOT / "uploads"
DB_PATH = DATA_DIR / "marketplace.db"

PORT = int(os.environ.get("PORT", "8000"))
HOST = os.environ.get("HOST", "127.0.0.1")
STRIPE_SECRET_KEY = os.environ.get("STRIPE_SECRET_KEY", "").strip()
STRIPE_WEBHOOK_SECRET = os.environ.get("STRIPE_WEBHOOK_SECRET", "").strip()
PUBLIC_BASE_URL = os.environ.get(
    "PUBLIC_BASE_URL",
    f"http://{'127.0.0.1' if HOST in ('0.0.0.0', '') else HOST}:{PORT}",
).rstrip("/")
SITE_ORIGIN = urlsplit(PUBLIC_BASE_URL).scheme + "://" + urlsplit(PUBLIC_BASE_URL).netloc
COOKIE_SECURE = PUBLIC_BASE_URL.startswith("https://")
SITE_URL_PLACEHOLDER = "__SITE_URL__"

SESSION_TTL = 7 * 24 * 60 * 60  # 7 days
MAX_BODY = 16 * 1024 * 1024
MAX_IMAGE_BYTES = 2 * 1024 * 1024
MAX_IMAGES = 6
PBKDF2_ROUNDS = 120000

CATEGORIES = [
    "Electronics",
    "Furniture",
    "Fashion",
    "Home & Garden",
    "Sports & Outdoors",
    "Books",
    "Toys & Games",
    "Other",
]
CONDITIONS = ["New", "Like New", "Good", "Fair"]
LISTING_TYPES = ("sale", "trade", "both")
MAX_SPECS = 24
PAYMENT_METHODS = {
    "card": ("Card", "Credit or debit card via secure checkout"),
    "paypal": ("PayPal", "Pay with your PayPal balance or linked account"),
    "apple_pay": ("Apple Pay", "Fast checkout with your Apple wallet"),
    "google_pay": ("Google Pay", "Fast checkout with your Google wallet"),
    "bank_transfer": ("Bank transfer", "Pay directly from your bank account"),
    "cash": ("Cash on delivery", "Pay the seller when you receive the item"),
}
IMAGE_EXTS = {
    "image/png": "png",
    "image/jpeg": "jpg",
    "image/webp": "webp",
    "image/gif": "gif",
}

MIME_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".htm": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".mjs": "application/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".gif": "image/gif",
    ".ico": "image/x-icon",
    ".md": "text/markdown; charset=utf-8",
    ".txt": "text/plain; charset=utf-8",
}

EMAIL_RE = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")
DATA_URL_RE = re.compile(
    r"^data:(image/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/=\s]+)$",
    re.IGNORECASE,
)

# ---------------------------------------------------------------------------
# Errors and small utilities
# ---------------------------------------------------------------------------


class ApiError(Exception):
    """An API error with an explicit HTTP status."""

    def __init__(self, status, message):
        super().__init__(message)
        self.status = status
        self.message = message


def now():
    return datetime.now(timezone.utc).isoformat()


def parse_int(value, name, default=None, minimum=None, maximum=None):
    if value is None or value == "":
        if default is None:
            raise ApiError(400, f"{name} is required")
        return default
    try:
        number = int(value)
    except (TypeError, ValueError):
        raise ApiError(400, f"{name} must be an integer")
    if minimum is not None and number < minimum:
        raise ApiError(400, f"{name} must be >= {minimum}")
    if maximum is not None and number > maximum:
        raise ApiError(400, f"{name} must be <= {maximum}")
    return number


def parse_number(value, name, minimum=None):
    if isinstance(value, bool):
        raise ApiError(400, f"{name} must be a number")
    try:
        number = float(value)
    except (TypeError, ValueError):
        raise ApiError(400, f"{name} must be a number")
    if not math.isfinite(number):
        raise ApiError(400, f"{name} must be a finite number")
    if minimum is not None and number < minimum:
        raise ApiError(400, f"{name} must be >= {minimum}")
    return number


def qone(query, key, default=None):
    values = query.get(key)
    return values[0] if values else default


# ---------------------------------------------------------------------------
# Passwords and sessions
# ---------------------------------------------------------------------------


def hash_password(password, salt=None):
    if salt is None:
        salt = secrets.token_bytes(16)
    derived = hashlib.pbkdf2_hmac(
        "sha256", password.encode("utf-8"), salt, PBKDF2_ROUNDS
    )
    return f"{salt.hex()}${derived.hex()}"


def verify_password(password, stored):
    try:
        salt_hex, hash_hex = stored.split("$", 1)
        derived = hashlib.pbkdf2_hmac(
            "sha256", password.encode("utf-8"), bytes.fromhex(salt_hex), PBKDF2_ROUNDS
        )
        return hmac.compare_digest(derived.hex(), hash_hex)
    except Exception:
        return False


def session_token(self):
    raw = self.headers.get("Cookie", "")
    for part in raw.split(";"):
        key, _, value = part.strip().partition("=")
        if key == "mk_session":
            return value
    return ""


def create_session(conn, user_id):
    token = secrets.token_urlsafe(32)
    with conn:
        conn.execute(
            "INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, ?)",
            (token, user_id, time.time() + SESSION_TTL),
        )
    secure = "; Secure" if COOKIE_SECURE else ""
    return (
        f"mk_session={token}; HttpOnly; SameSite=Lax; Path=/; "
        f"Max-Age={SESSION_TTL}{secure}"
    )


def clear_session_cookie():
    secure = "; Secure" if COOKIE_SECURE else ""
    return f"mk_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0{secure}"


# ---------------------------------------------------------------------------
# Database (per-request connections, WAL mode, shared write lock)
# ---------------------------------------------------------------------------

DB_LOCK = threading.RLock()


def db():
    """Return a per-request SQLite connection."""
    conn = sqlite3.connect(str(DB_PATH), check_same_thread=False, timeout=15)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA busy_timeout=15000")
    return conn


@contextmanager
def write_tx(conn):
    """Serialize write transactions across request threads."""
    with DB_LOCK:
        with conn:
            yield conn


SCHEMA = """
CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    email TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    is_admin INTEGER DEFAULT 0,
    location TEXT DEFAULT '',
    bio TEXT DEFAULT '',
    avatar_color TEXT DEFAULT '#3f7d4f',
    created_at TEXT
);
CREATE TABLE IF NOT EXISTS sessions (
    token TEXT PRIMARY KEY,
    user_id INTEGER,
    expires_at REAL
);
CREATE TABLE IF NOT EXISTS listings (
    id INTEGER PRIMARY KEY,
    user_id INTEGER,
    title TEXT,
    description TEXT,
    category TEXT,
    condition TEXT,
    price REAL,
    listing_type TEXT CHECK(listing_type IN ('sale','trade','both')),
    trade_for TEXT DEFAULT '',
    specs TEXT DEFAULT '[]',
    status TEXT DEFAULT 'active',
    views INTEGER DEFAULT 0,
    created_at TEXT,
    updated_at TEXT
);
CREATE TABLE IF NOT EXISTS listing_images (
    id INTEGER PRIMARY KEY,
    listing_id INTEGER,
    url TEXT,
    sort_order INTEGER
);
CREATE TABLE IF NOT EXISTS orders (
    id INTEGER PRIMARY KEY,
    listing_id INTEGER,
    buyer_id INTEGER,
    seller_id INTEGER,
    amount REAL,
    status TEXT DEFAULT 'awaiting_payment',
    payment_provider TEXT DEFAULT 'demo',
    payment_method TEXT DEFAULT 'card',
    stripe_session_id TEXT DEFAULT '',
    created_at TEXT,
    updated_at TEXT
);
CREATE TABLE IF NOT EXISTS trades (
    id INTEGER PRIMARY KEY,
    listing_id INTEGER,
    offered_listing_id INTEGER,
    from_user_id INTEGER,
    to_user_id INTEGER,
    message TEXT,
    status TEXT DEFAULT 'pending',
    created_at TEXT,
    updated_at TEXT
);
CREATE TABLE IF NOT EXISTS conversations (
    id INTEGER PRIMARY KEY,
    listing_id INTEGER,
    user1_id INTEGER,
    user2_id INTEGER,
    created_at TEXT,
    updated_at TEXT
);
CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY,
    conversation_id INTEGER,
    sender_id INTEGER,
    body TEXT,
    created_at TEXT,
    read_at TEXT
);
CREATE TABLE IF NOT EXISTS reports (
    id INTEGER PRIMARY KEY,
    listing_id INTEGER,
    reporter_id INTEGER,
    reason TEXT,
    status TEXT DEFAULT 'open',
    created_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_listings_status ON listings(status);
CREATE INDEX IF NOT EXISTS idx_listings_user ON listings(user_id);
CREATE INDEX IF NOT EXISTS idx_images_listing ON listing_images(listing_id);
CREATE INDEX IF NOT EXISTS idx_orders_buyer ON orders(buyer_id);
CREATE INDEX IF NOT EXISTS idx_orders_seller ON orders(seller_id);
CREATE INDEX IF NOT EXISTS idx_trades_from ON trades(from_user_id);
CREATE INDEX IF NOT EXISTS idx_trades_to ON trades(to_user_id);
CREATE INDEX IF NOT EXISTS idx_messages_conversation ON messages(conversation_id);
CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);
"""


# Simple vector icons used for sample listing images (no product name text).
CATEGORY_ICONS = {
    "Electronics": (
        '<rect x="220" y="180" width="200" height="140" rx="18"/>'
        '<circle cx="320" cy="250" r="44"/>'
        '<path d="M270 180l14-20h72l14 20"/>'
    ),
    "Furniture": (
        '<path d="M245 175h150v90H245z"/>'
        '<path d="M255 265h130v40H255z"/>'
        '<path d="M270 305v45M370 305v45"/>'
    ),
    "Fashion": (
        '<path d="M245 210h150l14 140H231z"/>'
        '<path d="M285 210v-20a35 35 0 0 1 70 0v20"/>'
    ),
    "Home & Garden": (
        '<path d="M320 315c-60-20-85-65-80-120 55 0 95 35 100 90"/>'
        '<path d="M320 315c0-60 30-100 85-115 8 60-25 105-85 115"/>'
        '<path d="M320 315v55"/>'
    ),
    "Sports & Outdoors": (
        '<path d="M190 320l80-120 55 80 40-55 85 95z"/>'
        '<circle cx="400" cy="170" r="24"/>'
    ),
    "Books": (
        '<path d="M320 200c-30-20-65-25-100-20v120c35-5 70 0 100 20 30-20 65-25 100-20V180c-35-5-70 0-100 20z"/>'
        '<path d="M320 200v120"/>'
    ),
    "Toys & Games": (
        '<path d="m320 165 32 68 75 10-55 52 14 74-66-36-66 36 14-74-55-52 75-10z"/>'
    ),
    "Other": (
        '<path d="M320 160v130M255 225h130"/>'
        '<circle cx="320" cy="225" r="30"/>'
    ),
}
CATEGORY_COLORS = {
    "Electronics": "#2f6f8f",
    "Furniture": "#8a5a2b",
    "Fashion": "#8f3f3f",
    "Home & Garden": "#3f7d4f",
    "Sports & Outdoors": "#b0652a",
    "Books": "#4b4f8f",
    "Toys & Games": "#3f7d4f",
    "Other": "#9a7b2c",
}


def svg_data_url(category, color=None):
    color = color or CATEGORY_COLORS.get(category, "#3f7d4f")
    icon = CATEGORY_ICONS.get(category, CATEGORY_ICONS["Other"])
    svg = (
        '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="480" viewBox="0 0 640 480">'
        f'<rect width="640" height="480" fill="{color}"/>'
        '<circle cx="320" cy="235" r="165" fill="#ffffff" fill-opacity=".08"/>'
        '<circle cx="320" cy="235" r="150" fill="none" stroke="#ffffff" stroke-opacity=".28" stroke-width="4"/>'
        f'<g fill="none" stroke="#ffffff" stroke-width="9" stroke-linecap="round" stroke-linejoin="round">{icon}</g>'
        '<text x="320" y="435" font-size="20" font-family="sans-serif" fill="#ffffff" '
        'fill-opacity=".85" text-anchor="middle" letter-spacing="3">MERIDIAN MARKET</text>'
        "</svg>"
    )
    return "data:image/svg+xml;base64," + base64.b64encode(svg.encode()).decode()


def decode_svg_data_url(url):
    """Return the decoded SVG for a generated placeholder, or None."""
    try:
        return base64.b64decode(url.split(",", 1)[1]).decode("utf-8")
    except Exception:
        return None


def svg_placeholder_color(url):
    """Keep the original colour when upgrading an old text-based placeholder."""
    svg = decode_svg_data_url(url)
    if svg:
        match = re.search(r'<rect[^>]*fill="(#[0-9a-fA-F]{6})"', svg)
        if match:
            return match.group(1)
    return None


SEED_LISTINGS = [
    ("Vintage 35mm Film Camera", "A fully working 35mm film camera with a sharp 50mm lens. Light meter works and the shutter fires at all speeds. Comes with a strap and soft pouch.", "Electronics", "Good", 120.0, "sale", "", "#2f6f8f"),
    ("Mid-Century Lounge Chair", "Comfortable lounge chair with walnut frame and original upholstery. Some gentle wear consistent with age, structurally solid and very comfortable.", "Furniture", "Fair", 240.0, "sale", "", "#8a5a2b"),
    ("Leather Weekender Bag", "Genuine leather overnight bag, roomy main compartment and a zip pocket inside. Barely used and in excellent condition.", "Fashion", "Like New", 85.0, "both", "Camera gear or a good book", "#8f3f3f"),
    ("Indoor Herb Garden Kit", "Complete starter kit with four pots, seeds, soil pellets and a grow light. Perfect for a sunny kitchen windowsill.", "Home & Garden", "New", 35.0, "sale", "", "#3f7d4f"),
    ("Trail Running Shoes, Size 10", "Lightweight trail shoes with plenty of tread left. Worn twice on dry trails, cleaned and ready to go.", "Sports & Outdoors", "Good", 55.0, "sale", "", "#b0652a"),
    ("Python Programming Book Set", "Three well-loved Python books covering basics, web development and data work. Pages are clean, covers show light shelf wear.", "Books", "Like New", 40.0, "trade", "Any science-fiction paperback", "#4b4f8f"),
    ("Wooden Puzzle Collection", "Six interlocking wooden puzzles ranging from easy to tricky. All pieces present and stored in a drawstring bag.", "Toys & Games", "Good", 25.0, "both", "Board games or puzzles", "#3f7d4f"),
    ("Mechanical Keyboard, Brown Switches", "Compact mechanical keyboard with tactile brown switches. All keys tested, braided cable included, no chipped caps.", "Electronics", "Like New", 95.0, "sale", "", "#34536b"),
    ("Ceramic Dinnerware Set", "Hand-glazed stoneware set for four: plates, bowls and mugs. Oven and dishwasher safe, never used.", "Home & Garden", "New", 60.0, "sale", "", "#7a5b9e"),
    ("Classic Denim Jacket", "A worn-in denim jacket with a relaxed fit. No tears or stains, just the right amount of fading.", "Fashion", "Good", 45.0, "both", "Size M outerwear", "#3f5f8f"),
    ("Mountain Bike Helmet", "Adjustable cycling helmet with washable padding. Lightweight and certified, only used on a handful of rides.", "Sports & Outdoors", "Like New", 30.0, "sale", "", "#c26a2d"),
    ("Antique Brass Desk Lamp", "Solid brass desk lamp with a warm adjustable shade. Rewired recently and fully functional, lovely patina.", "Other", "Fair", 75.0, "sale", "", "#9a7b2c"),
    ("Board Game Bundle", "Five family board games in good condition, all boxes and components complete. Great way to start a game night.", "Toys & Games", "Good", 50.0, "trade", "Puzzles or books", "#a23b5c"),
    ("Espresso Hand Grinder", "Stainless steel hand grinder with consistent burrs. Clean and ready for a home espresso setup.", "Home & Garden", "Good", 65.0, "sale", "", "#5c5c5c"),
]

# Specifications for the sample listings, shown on their detail pages.
SEED_SPECS = {
    "Vintage 35mm Film Camera": [
        {"label": "Brand", "value": "Canon"},
        {"label": "Model", "value": "AE-1 Program"},
        {"label": "Lens", "value": "50mm f/1.8"},
        {"label": "Film format", "value": "35mm"},
    ],
    "Mid-Century Lounge Chair": [
        {"label": "Frame", "value": "Solid walnut"},
        {"label": "Upholstery", "value": "Original woven fabric"},
        {"label": "Width", "value": "28 in"},
        {"label": "Era", "value": "1960s"},
    ],
    "Leather Weekender Bag": [
        {"label": "Material", "value": "Full-grain leather"},
        {"label": "Dimensions", "value": '20 × 11 × 9 in'},
        {"label": "Closure", "value": "YKK zipper"},
        {"label": "Colour", "value": "Tan"},
    ],
    "Indoor Herb Garden Kit": [
        {"label": "Includes", "value": "4 pots, seeds, soil pellets, grow light"},
        {"label": "Power", "value": "USB-C"},
        {"label": "Height", "value": "12 in"},
    ],
    "Trail Running Shoes, Size 10": [
        {"label": "Brand", "value": "Salomon"},
        {"label": "Size", "value": "US 10 / EU 44"},
        {"label": "Weight", "value": "265 g per shoe"},
        {"label": "Heel drop", "value": "8 mm"},
    ],
    "Python Programming Book Set": [
        {"label": "Books", "value": "3 paperbacks"},
        {"label": "Topics", "value": "Basics, web development, data"},
        {"label": "Language", "value": "English"},
    ],
    "Wooden Puzzle Collection": [
        {"label": "Pieces", "value": "6 interlocking puzzles"},
        {"label": "Material", "value": "Beechwood"},
        {"label": "Age", "value": "5+"},
        {"label": "Storage", "value": "Drawstring bag included"},
    ],
    "Mechanical Keyboard, Brown Switches": [
        {"label": "Switches", "value": "Tactile brown"},
        {"label": "Layout", "value": "65% compact"},
        {"label": "Connection", "value": "USB-C, braided cable"},
        {"label": "Keycaps", "value": "PBT"},
    ],
    "Ceramic Dinnerware Set": [
        {"label": "Material", "value": "Hand-glazed stoneware"},
        {"label": "Serves", "value": "4"},
        {"label": "Includes", "value": "Plates, bowls and mugs"},
        {"label": "Care", "value": "Oven and dishwasher safe"},
    ],
    "Classic Denim Jacket": [
        {"label": "Brand", "value": "Levi's"},
        {"label": "Size", "value": "Medium"},
        {"label": "Material", "value": "100% cotton denim"},
        {"label": "Fit", "value": "Relaxed"},
    ],
    "Mountain Bike Helmet": [
        {"label": "Brand", "value": "Giro"},
        {"label": "Size", "value": "Adjustable M/L"},
        {"label": "Certification", "value": "CPSC"},
        {"label": "Weight", "value": "320 g"},
    ],
    "Antique Brass Desk Lamp": [
        {"label": "Material", "value": "Solid brass"},
        {"label": "Height", "value": "15 in"},
        {"label": "Bulb", "value": "E27, LED ready"},
        {"label": "Era", "value": "1970s"},
    ],
    "Board Game Bundle": [
        {"label": "Games", "value": "5 family titles"},
        {"label": "Players", "value": "2–6"},
        {"label": "Age", "value": "8+"},
        {"label": "Contents", "value": "Boxes and pieces complete"},
    ],
    "Espresso Hand Grinder": [
        {"label": "Material", "value": "Stainless steel"},
        {"label": "Burrs", "value": "Conical"},
        {"label": "Grind steps", "value": "24"},
        {"label": "Weight", "value": "480 g"},
    ],
}


def normalize_specs(value):
    """Turn form lines or a list into a compact JSON list of label/value pairs."""
    if value is None:
        return "[]"
    if isinstance(value, str):
        lines = value.splitlines()
    elif isinstance(value, list):
        lines = value
    else:
        raise ApiError(400, "specs must be a list of 'Label: value' lines")
    specs = []
    for line in lines:
        if isinstance(line, dict):
            label = str(line.get("label") or "").strip()
            spec_value = str(line.get("value") or "").strip()
        else:
            text = str(line or "").strip()
            if not text:
                continue
            if ":" in text:
                label, spec_value = (part.strip() for part in text.split(":", 1))
            else:
                label, spec_value = "", text
        if not label and not spec_value:
            continue
        if len(label) > 40 or len(spec_value) > 160:
            raise ApiError(400, "specification labels (40) or values (160) are too long")
        specs.append({"label": label, "value": spec_value})
        if len(specs) >= MAX_SPECS:
            break
    return json.dumps(specs, ensure_ascii=False)


def parse_specs(raw):
    """Return stored specs as a JSON-safe list for the API."""
    try:
        data = json.loads(raw or "[]")
        if isinstance(data, list):
            return [
                {"label": str(item.get("label") or ""), "value": str(item.get("value") or "")}
                for item in data
                if isinstance(item, dict)
            ]
    except (ValueError, TypeError):
        pass
    return []


def init_db():
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    UPLOAD_DIR.mkdir(parents=True, exist_ok=True)
    conn = db()
    try:
        conn.execute("PRAGMA journal_mode=WAL")
        conn.executescript(SCHEMA)
        # Existing databases need the new specifications column.
        columns = {row[1] for row in conn.execute("PRAGMA table_info(listings)").fetchall()}
        if "specs" not in columns:
            with write_tx(conn):
                conn.execute("ALTER TABLE listings ADD COLUMN specs TEXT DEFAULT '[]'")
        order_columns = {row[1] for row in conn.execute("PRAGMA table_info(orders)").fetchall()}
        if "payment_method" not in order_columns:
            with write_tx(conn):
                conn.execute("ALTER TABLE orders ADD COLUMN payment_method TEXT DEFAULT 'card'")
        with write_tx(conn):
            count = conn.execute("SELECT COUNT(*) FROM users").fetchone()[0]
            if count == 0:
                seed_users = [
                    ("Demo User", "demo@example.com", "demo1234", 0, "#3f7d4f"),
                    ("Sam Seller", "seller@example.com", "seller1234", 0, "#3f7d9f"),
                    ("Admin User", "admin@example.com", "admin1234", 1, "#6b4fa0"),
                ]
                user_ids = []
                for name, email, password, admin, color in seed_users:
                    cur = conn.execute(
                        "INSERT INTO users (name, email, password_hash, is_admin, "
                        "location, bio, avatar_color, created_at) "
                        "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                        (
                            name,
                            email,
                            hash_password(password),
                            admin,
                            "Portland, OR" if admin == 0 else "Admin HQ",
                            "Marketplace member" if admin == 0 else "Site administrator",
                            color,
                            now(),
                        ),
                    )
                    user_ids.append(cur.lastrowid)

                for index, item in enumerate(SEED_LISTINGS):
                    title, desc, category, condition, price, ltype, trade_for, color = item
                    stamp = now()
                    cur = conn.execute(
                        "INSERT INTO listings (user_id, title, description, category, "
                        "condition, price, listing_type, trade_for, specs, status, views, "
                        "created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, "
                        "'active', ?, ?, ?)",
                        (
                            user_ids[index % 2],
                            title,
                            desc,
                            category,
                            condition,
                            price,
                            ltype,
                            trade_for,
                            normalize_specs(SEED_SPECS.get(title, [])),
                            (index * 7) % 23,
                            stamp,
                            stamp,
                        ),
                    )
                    conn.execute(
                        "INSERT INTO listing_images (listing_id, url, sort_order) "
                        "VALUES (?, ?, 0)",
                        (cur.lastrowid, svg_data_url(category, color)),
                    )
        # Backfill specifications for listings created before this feature.
        with write_tx(conn):
            for row in conn.execute("SELECT id, title, specs FROM listings").fetchall():
                if not row["specs"] or row["specs"] == "[]":
                    seeded = SEED_SPECS.get(row["title"])
                    if seeded:
                        conn.execute(
                            "UPDATE listings SET specs = ? WHERE id = ?",
                            (normalize_specs(seeded), row["id"]),
                        )
        # Replace older placeholders that printed the product name with category icons.
        with write_tx(conn):
            placeholders = conn.execute(
                "SELECT li.id AS image_id, li.url AS url, l.category AS category "
                "FROM listing_images li JOIN listings l ON l.id = li.listing_id "
                "WHERE li.url LIKE 'data:image/svg+xml;base64,%'"
            ).fetchall()
            for row in placeholders:
                svg = decode_svg_data_url(row["url"])
                if svg and "MERIDIAN MARKET" in svg:
                    continue  # already an icon-based placeholder
                conn.execute(
                    "UPDATE listing_images SET url = ? WHERE id = ?",
                    (svg_data_url(row["category"], svg_placeholder_color(row["url"])), row["image_id"]),
                )
    finally:
        conn.close()


# ---------------------------------------------------------------------------
# HTTP response helpers
# ---------------------------------------------------------------------------

SECURITY_HEADERS = {
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "strict-origin-when-cross-origin",
    "Permissions-Policy": "geolocation=(), microphone=(), camera=()",
    "Cross-Origin-Opener-Policy": "same-origin",
}
HTML_CSP = (
    "default-src 'self'; base-uri 'self'; frame-ancestors 'none'; "
    "form-action 'self' https://formspree.io; "
    "script-src 'self' 'unsafe-inline'; "  # JSON-LD blocks are inert but inline
    "style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; "
    "font-src 'self' data:; connect-src 'self' https://formspree.io "
    "https://api.stripe.com"
)


def send_security_headers(self, content_type=""):
    for key, value in SECURITY_HEADERS.items():
        self.send_header(key, value)
    if content_type.startswith("text/html"):
        self.send_header("Content-Security-Policy", HTML_CSP)


def send_json(self, status, payload, headers=None):
    body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    self.send_response(status)
    self.send_header("Content-Type", "application/json; charset=utf-8")
    self.send_header("Content-Length", str(len(body)))
    self.send_header("Cache-Control", "no-store")
    self.send_header("Access-Control-Allow-Origin", SITE_ORIGIN)
    send_security_headers(self)
    for key, value in (headers or {}).items():
        self.send_header(key, value)
    self.end_headers()
    if self.command != "HEAD":
        self.wfile.write(body)


def ok(self, data, status=200, headers=None):
    send_json(self, status, {"ok": True, "data": data}, headers)


def fail(self, status, message):
    send_json(self, status, {"ok": False, "error": str(message)})


def read_raw(self, max_bytes=MAX_BODY):
    length = int(self.headers.get("Content-Length") or 0)
    if length < 0 or length > max_bytes:
        raise ApiError(400, "Request body is too large")
    return self.rfile.read(length) if length else b""


def read_json(self):
    raw = read_raw(self)
    if not raw:
        return {}
    try:
        data = json.loads(raw.decode("utf-8"))
    except Exception:
        raise ApiError(400, "Invalid JSON body")
    if not isinstance(data, dict):
        raise ApiError(400, "JSON body must be an object")
    return data


# ---------------------------------------------------------------------------
# Auth helpers
# ---------------------------------------------------------------------------


def require_auth(self, conn):
    token = session_token(self)
    if not token:
        raise ApiError(401, "Authentication required")
    user = conn.execute(
        "SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id "
        "WHERE s.token = ? AND s.expires_at > ?",
        (token, time.time()),
    ).fetchone()
    if user is None:
        raise ApiError(401, "Session expired or invalid")
    return user


def require_admin(self, conn):
    user = require_auth(self, conn)
    if not user["is_admin"]:
        raise ApiError(403, "Administrator access required")
    return user


# ---------------------------------------------------------------------------
# Image uploads
# ---------------------------------------------------------------------------


def save_data_url_images(images):
    if images is None:
        return []
    if not isinstance(images, list):
        raise ApiError(400, "images must be an array of data URLs")
    if len(images) > MAX_IMAGES:
        raise ApiError(400, f"A listing may have at most {MAX_IMAGES} images")

    written = []
    urls = []
    try:
        for item in images:
            if not isinstance(item, str):
                raise ApiError(400, "Each image must be a data URL string")
            match = DATA_URL_RE.fullmatch(item.strip())
            if not match:
                raise ApiError(400, "Images must be base64 data URLs with a supported mime type")
            mime = match.group(1).lower()
            if mime not in IMAGE_EXTS:
                raise ApiError(400, f"Unsupported image mime type: {mime}")
            encoded = re.sub(r"\s+", "", match.group(2))
            try:
                raw = base64.b64decode(encoded, validate=True)
            except Exception:
                raise ApiError(400, "Image data is not valid base64")
            if not raw:
                raise ApiError(400, "Image data is empty")
            if len(raw) > MAX_IMAGE_BYTES:
                raise ApiError(400, "Each image must be 2 MB or smaller")
            filename = f"{uuid.uuid4().hex}.{IMAGE_EXTS[mime]}"
            path = UPLOAD_DIR / filename
            path.write_bytes(raw)
            written.append(path)
            urls.append(f"/uploads/{filename}")
    except Exception:
        for path in written:
            try:
                path.unlink(missing_ok=True)
            except OSError:
                pass
        raise
    return urls


def remove_upload_files(urls):
    for url in urls or []:
        if not isinstance(url, str) or not url.startswith("/uploads/"):
            continue
        filename = url[len("/uploads/") :]
        if not filename or "/" in filename or "\\" in filename:
            continue
        try:
            (UPLOAD_DIR / filename).unlink(missing_ok=True)
        except OSError:
            pass


# ---------------------------------------------------------------------------
# Row serializers
# ---------------------------------------------------------------------------


def user_json(row):
    if row is None:
        return None
    return {
        "id": row["id"],
        "name": row["name"],
        "email": row["email"],
        "is_admin": bool(row["is_admin"]),
        "location": row["location"] or "",
        "bio": row["bio"] or "",
        "avatar_color": row["avatar_color"] or "#3f7d4f",
        "created_at": row["created_at"],
    }


def image_urls(conn, listing_id):
    rows = conn.execute(
        "SELECT url FROM listing_images WHERE listing_id = ? "
        "ORDER BY sort_order ASC, id ASC",
        (listing_id,),
    ).fetchall()
    return [row["url"] for row in rows]


def seller_json(conn, user_id):
    row = conn.execute("SELECT * FROM users WHERE id = ?", (user_id,)).fetchone()
    if row is None:
        return {"id": user_id, "name": "Unknown", "avatar_color": "#888888", "location": ""}
    return {
        "id": row["id"],
        "name": row["name"],
        "avatar_color": row["avatar_color"] or "#3f7d4f",
        "location": row["location"] or "",
    }


def listing_json(conn, row, full=False):
    if row is None:
        return None
    images = image_urls(conn, row["id"])
    data = {
        "id": row["id"],
        "title": row["title"],
        "price": row["price"],
        "condition": row["condition"],
        "category": row["category"],
        "listing_type": row["listing_type"],
        "trade_for": row["trade_for"] or "",
        "specs": parse_specs(row["specs"]),
        "status": row["status"],
        "views": row["views"],
        "created_at": row["created_at"],
        "images": images,
        "seller": seller_json(conn, row["user_id"]),
    }
    if full:
        data["description"] = row["description"] or ""
        data["updated_at"] = row["updated_at"]
        data["user_id"] = row["user_id"]
    return data


def listing_summary(conn, row):
    if row is None:
        return {"id": 0, "title": "Removed listing", "price": 0, "image": None, "status": "removed"}
    images = image_urls(conn, row["id"])
    return {
        "id": row["id"],
        "title": row["title"],
        "price": row["price"],
        "condition": row["condition"],
        "category": row["category"],
        "listing_type": row["listing_type"],
        "status": row["status"],
        "image": images[0] if images else None,
    }


def get_listing(conn, listing_id):
    return conn.execute("SELECT * FROM listings WHERE id = ?", (listing_id,)).fetchone()


def get_listing_or_404(conn, listing_id):
    row = get_listing(conn, listing_id)
    if row is None:
        raise ApiError(404, "Listing not found")
    return row


def require_owner_or_admin(user, row):
    if user["id"] != row["user_id"] and not user["is_admin"]:
        raise ApiError(403, "You do not have permission to modify this listing")


def order_json(conn, row, viewer_id=None):
    listing = get_listing(conn, row["listing_id"])
    image = None
    title = "Removed listing"
    if listing is not None:
        title = listing["title"]
        images = image_urls(conn, listing["id"])
        image = images[0] if images else None
    other_id = row["seller_id"] if viewer_id == row["buyer_id"] else row["buyer_id"]
    other = conn.execute("SELECT name FROM users WHERE id = ?", (other_id,)).fetchone()
    return {
        "id": row["id"],
        "listing_id": row["listing_id"],
        "listing_title": title,
        "listing_image": image,
        "buyer_id": row["buyer_id"],
        "seller_id": row["seller_id"],
        "other_party": other["name"] if other else "Unknown",
        "amount": row["amount"],
        "status": row["status"],
        "payment_provider": row["payment_provider"],
        "payment_method": row["payment_method"] or "card",
        "payment_method_label": PAYMENT_METHODS.get(row["payment_method"] or "card", ("Card", ""))[0],
        "stripe_session_id": row["stripe_session_id"] or "",
        "created_at": row["created_at"],
        "updated_at": row["updated_at"],
    }


def trade_json(conn, row):
    from_user = conn.execute("SELECT name FROM users WHERE id = ?", (row["from_user_id"],)).fetchone()
    to_user = conn.execute("SELECT name FROM users WHERE id = ?", (row["to_user_id"],)).fetchone()
    return {
        "id": row["id"],
        "listing_id": row["listing_id"],
        "listing": listing_summary(conn, get_listing(conn, row["listing_id"])),
        "offered_listing_id": row["offered_listing_id"],
        "offered_listing": listing_summary(conn, get_listing(conn, row["offered_listing_id"])),
        "from_user_id": row["from_user_id"],
        "from_user_name": from_user["name"] if from_user else "Unknown",
        "to_user_id": row["to_user_id"],
        "to_user_name": to_user["name"] if to_user else "Unknown",
        "message": row["message"] or "",
        "status": row["status"],
        "created_at": row["created_at"],
        "updated_at": row["updated_at"],
    }


def message_json(row):
    return {
        "id": row["id"],
        "conversation_id": row["conversation_id"],
        "sender_id": row["sender_id"],
        "body": row["body"],
        "created_at": row["created_at"],
        "read_at": row["read_at"],
    }


def conversation_json(conn, row, me_id):
    other_id = row["user2_id"] if row["user1_id"] == me_id else row["user1_id"]
    other = conn.execute("SELECT * FROM users WHERE id = ?", (other_id,)).fetchone()
    last = conn.execute(
        "SELECT * FROM messages WHERE conversation_id = ? ORDER BY id DESC LIMIT 1",
        (row["id"],),
    ).fetchone()
    unread = conn.execute(
        "SELECT COUNT(*) FROM messages WHERE conversation_id = ? "
        "AND sender_id != ? AND read_at IS NULL",
        (row["id"], me_id),
    ).fetchone()[0]
    return {
        "id": row["id"],
        "listing_id": row["listing_id"],
        "listing": listing_summary(conn, get_listing(conn, row["listing_id"])),
        "other_user": user_json(other) if other else None,
        "last_message": message_json(last) if last else None,
        "unread": unread,
        "created_at": row["created_at"],
        "updated_at": row["updated_at"],
    }


def get_conversation_or_404(conn, conversation_id):
    row = conn.execute(
        "SELECT * FROM conversations WHERE id = ?", (conversation_id,)
    ).fetchone()
    if row is None:
        raise ApiError(404, "Conversation not found")
    return row


def require_participant(row, user_id):
    if user_id not in (row["user1_id"], row["user2_id"]):
        raise ApiError(403, "You are not a participant in this conversation")


# ---------------------------------------------------------------------------
# Listing validation
# ---------------------------------------------------------------------------


def validate_listing_changes(data, partial=False):
    changes = {}

    def need(key):
        return key in data or not partial

    if need("title"):
        value = str(data.get("title") or "").strip()
        if not 3 <= len(value) <= 120:
            raise ApiError(400, "title must be 3-120 characters")
        changes["title"] = value
    if need("description"):
        value = str(data.get("description") or "").strip()
        if not 10 <= len(value) <= 5000:
            raise ApiError(400, "description must be 10-5000 characters")
        changes["description"] = value
    if need("category"):
        value = data.get("category")
        if value not in CATEGORIES:
            raise ApiError(400, "Invalid category")
        changes["category"] = value
    if need("condition"):
        value = data.get("condition")
        if value not in CONDITIONS:
            raise ApiError(400, "Invalid condition")
        changes["condition"] = value
    if need("price"):
        changes["price"] = parse_number(data.get("price"), "price", minimum=0)
    if need("listing_type"):
        value = data.get("listing_type")
        if value not in LISTING_TYPES:
            raise ApiError(400, "listing_type must be sale, trade or both")
        changes["listing_type"] = value
    if need("trade_for"):
        changes["trade_for"] = str(data.get("trade_for") or "").strip()
    if need("specs"):
        changes["specs"] = normalize_specs(data.get("specs"))
    if partial and "status" in data:
        value = data.get("status")
        if value not in ("active", "sold", "traded"):
            raise ApiError(400, "status must be active, sold or traded")
        changes["status"] = value
    if not partial and changes.get("listing_type") in ("trade", "both"):
        if not changes.get("trade_for"):
            raise ApiError(400, "trade_for is required for trade/both listings")
    return changes


# ---------------------------------------------------------------------------
# Stripe helpers
# ---------------------------------------------------------------------------


def create_stripe_checkout(order, listing):
    success_url = (
        f"{PUBLIC_BASE_URL}/dashboard.html?payment=success&session_id={{CHECKOUT_SESSION_ID}}"
    )
    cancel_url = f"{PUBLIC_BASE_URL}/listing.html?id={order['listing_id']}"
    fields = {
        "mode": "payment",
        "line_items[0][price_data][currency]": "usd",
        "line_items[0][price_data][product_data][name]": listing["title"] or "Marketplace item",
        "line_items[0][price_data][unit_amount]": str(int(round(float(order["amount"]) * 100))),
        "line_items[0][quantity]": "1",
        "success_url": success_url,
        "cancel_url": cancel_url,
        "client_reference_id": str(order["id"]),
        "metadata[order_id]": str(order["id"]),
    }
    request = urllib_request.Request(
        "https://api.stripe.com/v1/checkout/sessions",
        data=urlencode(fields).encode("utf-8"),
        headers={
            "Authorization": f"Bearer {STRIPE_SECRET_KEY}",
            "Content-Type": "application/x-www-form-urlencoded",
            "User-Agent": "MarketplaceBackend/1.0",
        },
        method="POST",
    )
    try:
        with urllib_request.urlopen(request, timeout=20) as response:
            result = json.loads(response.read().decode("utf-8"))
    except Exception as exc:
        raise ApiError(500, f"Stripe checkout could not be created: {exc}")
    session_id = result.get("id")
    checkout_url = result.get("url")
    if not session_id or not checkout_url:
        raise ApiError(500, "Stripe did not return a checkout session")
    return session_id, checkout_url


def verify_stripe_signature(payload, header):
    if not STRIPE_WEBHOOK_SECRET:
        raise ApiError(400, "Stripe webhook secret is not configured")
    parts = {}
    for chunk in (header or "").split(","):
        key, sep, value = chunk.strip().partition("=")
        if sep:
            parts[key] = value
    timestamp = parts.get("t", "")
    signatures = [v for k, v in parts.items() if k == "v1"]
    if not timestamp or not signatures:
        raise ApiError(400, "Invalid Stripe-Signature header")
    signed = timestamp.encode("ascii") + b"." + payload
    expected = hmac.new(
        STRIPE_WEBHOOK_SECRET.encode("utf-8"), signed, hashlib.sha256
    ).hexdigest()
    if not any(hmac.compare_digest(expected, sig) for sig in signatures):
        raise ApiError(400, "Stripe signature verification failed")
    try:
        return json.loads(payload.decode("utf-8"))
    except Exception:
        raise ApiError(400, "Invalid webhook payload")


# ---------------------------------------------------------------------------
# API route helpers
# ---------------------------------------------------------------------------


def handle_listings_list(self, conn, query):
    status = qone(query, "status", "active")
    search = (qone(query, "search") or "").strip()
    category = qone(query, "category")
    ltype = qone(query, "type")
    condition = qone(query, "condition")
    minimum = qone(query, "min")
    maximum = qone(query, "max")
    sort = qone(query, "sort", "newest")
    limit = parse_int(qone(query, "limit"), "limit", default=24, minimum=1, maximum=60)
    offset = parse_int(qone(query, "offset"), "offset", default=0, minimum=0)

    clauses = ["status = ?"]
    params = [status]
    if search:
        clauses.append("(title LIKE ? OR description LIKE ?)")
        params.extend([f"%{search}%", f"%{search}%"])
    if category:
        clauses.append("category = ?")
        params.append(category)
    if ltype:
        if ltype not in LISTING_TYPES:
            raise ApiError(400, "type must be sale, trade or both")
        clauses.append("listing_type = ?")
        params.append(ltype)
    if condition:
        clauses.append("condition = ?")
        params.append(condition)
    if minimum not in (None, ""):
        clauses.append("price >= ?")
        params.append(parse_number(minimum, "min"))
    if maximum not in (None, ""):
        clauses.append("price <= ?")
        params.append(parse_number(maximum, "max"))

    where = " AND ".join(clauses)
    order_by = {
        "newest": "created_at DESC, id DESC",
        "price_asc": "price ASC, id ASC",
        "price_desc": "price DESC, id DESC",
    }.get(sort)
    if order_by is None:
        raise ApiError(400, "sort must be newest, price_asc or price_desc")

    total = conn.execute(
        f"SELECT COUNT(*) FROM listings WHERE {where}", params
    ).fetchone()[0]
    rows = conn.execute(
        f"SELECT * FROM listings WHERE {where} ORDER BY {order_by} LIMIT ? OFFSET ?",
        params + [limit, offset],
    ).fetchall()
    return {"items": [listing_json(conn, row) for row in rows], "total": total}


def create_listing(self, conn, user, data):
    changes = validate_listing_changes(data, partial=False)
    urls = save_data_url_images(data.get("images"))
    if not urls:
        raise ApiError(400, "At least one product photo is required")
    try:
        stamp = now()
        with write_tx(conn):
            cur = conn.execute(
                "INSERT INTO listings (user_id, title, description, category, condition, "
                "price, listing_type, trade_for, specs, status, views, created_at, updated_at) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', 0, ?, ?)",
                (
                    user["id"],
                    changes["title"],
                    changes["description"],
                    changes["category"],
                    changes["condition"],
                    changes["price"],
                    changes["listing_type"],
                    changes["trade_for"],
                    changes["specs"],
                    stamp,
                    stamp,
                ),
            )
            listing_id = cur.lastrowid
            for index, url in enumerate(urls):
                conn.execute(
                    "INSERT INTO listing_images (listing_id, url, sort_order) VALUES (?, ?, ?)",
                    (listing_id, url, index),
                )
    except Exception:
        remove_upload_files(urls)
        raise
    return listing_json(conn, get_listing(conn, listing_id), full=True)


def update_listing(self, conn, user, listing_id, data):
    row = get_listing_or_404(conn, listing_id)
    require_owner_or_admin(user, row)
    changes = validate_listing_changes(data, partial=True)
    final_type = changes.get("listing_type", row["listing_type"])
    final_trade_for = changes.get("trade_for", row["trade_for"] or "")
    if final_type in ("trade", "both") and not final_trade_for:
        raise ApiError(400, "trade_for is required for trade/both listings")
    if changes:
        changes["updated_at"] = now()
        assignments = ", ".join(f"{key} = ?" for key in changes)
        with write_tx(conn):
            conn.execute(
                f"UPDATE listings SET {assignments} WHERE id = ?",
                list(changes.values()) + [listing_id],
            )
    return listing_json(conn, get_listing(conn, listing_id), full=True)


def delete_listing(self, conn, user, listing_id):
    row = get_listing_or_404(conn, listing_id)
    require_owner_or_admin(user, row)
    urls = image_urls(conn, listing_id)
    with write_tx(conn):
        conn.execute("DELETE FROM listing_images WHERE listing_id = ?", (listing_id,))
        conn.execute(
            "UPDATE listings SET status = 'removed', updated_at = ? WHERE id = ?",
            (now(), listing_id),
        )
    remove_upload_files(urls)
    return {"id": listing_id, "status": "removed"}


def buy_listing(self, conn, user, listing_id, data=None):
    listing = get_listing_or_404(conn, listing_id)
    if listing["user_id"] == user["id"]:
        raise ApiError(400, "You cannot buy your own listing")
    if listing["status"] != "active":
        raise ApiError(409, "This listing is not available for purchase")
    method = str((data or {}).get("payment_method") or "card").strip().lower()
    if method not in PAYMENT_METHODS:
        raise ApiError(400, "Invalid payment method")
    # Only card checkouts use Stripe; other methods are handled manually or in demo mode.
    use_stripe = bool(STRIPE_SECRET_KEY) and method == "card"
    stamp = now()
    with write_tx(conn):
        cur = conn.execute(
            "INSERT INTO orders (listing_id, buyer_id, seller_id, amount, status, "
            "payment_provider, payment_method, stripe_session_id, created_at, updated_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, '', ?, ?)",
            (
                listing_id,
                user["id"],
                listing["user_id"],
                listing["price"],
                "awaiting_payment" if use_stripe else "paid",
                "stripe" if use_stripe else "demo-" + method,
                method,
                stamp,
                stamp,
            ),
        )
        order_id = cur.lastrowid
    order = conn.execute("SELECT * FROM orders WHERE id = ?", (order_id,)).fetchone()
    if not use_stripe:
        return {"order": order_json(conn, order, user["id"]), "demo": True}
    session_id, checkout_url = create_stripe_checkout(order, listing)
    with write_tx(conn):
        conn.execute(
            "UPDATE orders SET stripe_session_id = ?, updated_at = ? WHERE id = ?",
            (session_id, now(), order_id),
        )
    order = conn.execute("SELECT * FROM orders WHERE id = ?", (order_id,)).fetchone()
    return {"order": order_json(conn, order, user["id"]), "checkout_url": checkout_url}


def handle_stripe_webhook(self, conn):
    payload = read_raw(self)
    event = verify_stripe_signature(
        payload, self.headers.get("Stripe-Signature", "")
    )
    if event.get("type") == "checkout.session.completed":
        session_obj = event.get("data", {}).get("object", {}) or {}
        session_id = session_obj.get("id")
        if session_id:
            with write_tx(conn):
                conn.execute(
                    "UPDATE orders SET status = 'paid', updated_at = ? "
                    "WHERE stripe_session_id = ?",
                    (now(), session_id),
                )
    return {"received": True, "type": event.get("type", "")}


def handle_register(self, conn, data):
    name = str(data.get("name") or "").strip()
    email = str(data.get("email") or "").strip().lower()
    password = data.get("password")
    if not 2 <= len(name) <= 80:
        raise ApiError(400, "name must be 2-80 characters")
    if not EMAIL_RE.fullmatch(email):
        raise ApiError(400, "A valid email address is required")
    if not isinstance(password, str) or len(password) < 8:
        raise ApiError(400, "password must be at least 8 characters")
    exists = conn.execute("SELECT 1 FROM users WHERE email = ?", (email,)).fetchone()
    if exists:
        raise ApiError(409, "An account with that email already exists")
    try:
        with write_tx(conn):
            cur = conn.execute(
                "INSERT INTO users (name, email, password_hash, is_admin, location, bio, "
                "avatar_color, created_at) VALUES (?, ?, ?, 0, '', '', '#3f7d4f', ?)",
                (name, email, hash_password(password), now()),
            )
            user_id = cur.lastrowid
    except sqlite3.IntegrityError:
        raise ApiError(409, "An account with that email already exists")
    user = conn.execute("SELECT * FROM users WHERE id = ?", (user_id,)).fetchone()
    cookie = create_session(conn, user_id)
    ok(self, user_json(user), 201, {"Set-Cookie": cookie})


def handle_login(self, conn, data):
    email = str(data.get("email") or "").strip().lower()
    password = data.get("password")
    user = conn.execute("SELECT * FROM users WHERE email = ?", (email,)).fetchone()
    if user is None or not isinstance(password, str) or not verify_password(password, user["password_hash"]):
        raise ApiError(401, "Invalid email or password")
    cookie = create_session(conn, user["id"])
    ok(self, user_json(user), 200, {"Set-Cookie": cookie})


# ---------------------------------------------------------------------------
# Main API dispatcher
# ---------------------------------------------------------------------------


def handle_api(self, method, path, query, conn):
    # ---- Public -----------------------------------------------------------
    if path == "/api/health" and method == "GET":
        return ok(self, {"status": "ok", "stripe": bool(STRIPE_SECRET_KEY)})

    if path == "/api/categories" and method == "GET":
        return ok(self, CATEGORIES)

    if path == "/api/listings" and method == "GET":
        return ok(self, handle_listings_list(self, conn, query))

    if path == "/api/listings" and method == "POST":
        user = require_auth(self, conn)
        return ok(self, create_listing(self, conn, user, read_json(self)), 201)

    match = re.fullmatch(r"/api/listings/(\d+)", path)
    if match:
        listing_id = int(match.group(1))
        if method == "GET":
            row = get_listing_or_404(conn, listing_id)
            with write_tx(conn):
                conn.execute(
                    "UPDATE listings SET views = views + 1 WHERE id = ?", (listing_id,)
                )
            return ok(self, listing_json(conn, get_listing(conn, listing_id), full=True))
        if method == "PATCH":
            user = require_auth(self, conn)
            return ok(self, update_listing(self, conn, user, listing_id, read_json(self)))
        if method == "DELETE":
            user = require_auth(self, conn)
            return ok(self, delete_listing(self, conn, user, listing_id))

    match = re.fullmatch(r"/api/listings/(\d+)/buy", path)
    if match and method == "POST":
        user = require_auth(self, conn)
        data = read_json(self)
        return ok(self, buy_listing(self, conn, user, int(match.group(1)), data), 201)

    match = re.fullmatch(r"/api/listings/(\d+)/report", path)
    if match and method == "POST":
        user = require_auth(self, conn)
        listing_id = int(match.group(1))
        get_listing_or_404(conn, listing_id)
        data = read_json(self)
        reason = str(data.get("reason") or "").strip()
        if not reason:
            raise ApiError(400, "reason is required")
        existing = conn.execute(
            "SELECT 1 FROM reports WHERE listing_id = ? AND reporter_id = ?",
            (listing_id, user["id"]),
        ).fetchone()
        if existing:
            raise ApiError(409, "You have already reported this listing")
        with write_tx(conn):
            cur = conn.execute(
                "INSERT INTO reports (listing_id, reporter_id, reason, status, created_at) "
                "VALUES (?, ?, ?, 'open', ?)",
                (listing_id, user["id"], reason, now()),
            )
        report = conn.execute("SELECT * FROM reports WHERE id = ?", (cur.lastrowid,)).fetchone()
        return ok(
            self,
            {
                "id": report["id"],
                "listing_id": report["listing_id"],
                "reason": report["reason"],
                "status": report["status"],
                "created_at": report["created_at"],
            },
            201,
        )

    if path == "/api/stripe/webhook" and method == "POST":
        return ok(self, handle_stripe_webhook(self, conn))

    # ---- Authentication ---------------------------------------------------
    if path == "/api/auth/register" and method == "POST":
        return handle_register(self, conn, read_json(self))

    if path == "/api/auth/login" and method == "POST":
        return handle_login(self, conn, read_json(self))

    if path == "/api/auth/logout" and method == "POST":
        token = session_token(self)
        if token:
            with write_tx(conn):
                conn.execute("DELETE FROM sessions WHERE token = ?", (token,))
        return ok(self, {"logged_out": True}, 200, {"Set-Cookie": clear_session_cookie()})

    if path == "/api/auth/me" and method == "GET":
        token = session_token(self)
        if not token:
            return ok(self, {"user": None})
        row = conn.execute(
            "SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id "
            "WHERE s.token = ? AND s.expires_at > ?",
            (token, time.time()),
        ).fetchone()
        return ok(self, {"user": user_json(row)})

    # ---- My listings ------------------------------------------------------
    if path == "/api/me/listings" and method == "GET":
        user = require_auth(self, conn)
        rows = conn.execute(
            "SELECT * FROM listings WHERE user_id = ? "
            "ORDER BY created_at DESC, id DESC",
            (user["id"],),
        ).fetchall()
        return ok(self, [listing_json(conn, row) for row in rows])

    # ---- Orders -----------------------------------------------------------
    if path == "/api/orders":
        if method == "GET":
            user = require_auth(self, conn)
            rows = conn.execute(
                "SELECT * FROM orders WHERE buyer_id = ? OR seller_id = ? "
                "ORDER BY id DESC",
                (user["id"], user["id"]),
            ).fetchall()
            return ok(self, [order_json(conn, row, user["id"]) for row in rows])

    match = re.fullmatch(r"/api/orders/(\d+)", path)
    if match and method == "PATCH":
        user = require_auth(self, conn)
        order_id = int(match.group(1))
        order = conn.execute("SELECT * FROM orders WHERE id = ?", (order_id,)).fetchone()
        if order is None:
            raise ApiError(404, "Order not found")
        if user["id"] not in (order["buyer_id"], order["seller_id"]):
            raise ApiError(403, "You are not a party to this order")
        status = str(read_json(self).get("status") or "")
        current = order["status"]
        if status == "shipped":
            if user["id"] != order["seller_id"]:
                raise ApiError(403, "Only the seller can mark an order shipped")
            if current != "paid":
                raise ApiError(409, "Only a paid order can be shipped")
        elif status == "completed":
            if user["id"] != order["buyer_id"]:
                raise ApiError(403, "Only the buyer can complete an order")
            if current not in ("paid", "shipped"):
                raise ApiError(409, "This order cannot be completed")
        elif status == "cancelled":
            if current not in ("awaiting_payment", "paid"):
                raise ApiError(409, "This order can no longer be cancelled")
        else:
            raise ApiError(400, "Invalid order status")
        with write_tx(conn):
            conn.execute(
                "UPDATE orders SET status = ?, updated_at = ? WHERE id = ?",
                (status, now(), order_id),
            )
        updated = conn.execute("SELECT * FROM orders WHERE id = ?", (order_id,)).fetchone()
        return ok(self, order_json(conn, updated, user["id"]))

    # ---- Trades -----------------------------------------------------------
    if path == "/api/trades":
        if method == "POST":
            user = require_auth(self, conn)
            data = read_json(self)
            listing_id = parse_int(data.get("listing_id"), "listing_id", minimum=1)
            offered_id = parse_int(data.get("offered_listing_id"), "offered_listing_id", minimum=1)
            message = str(data.get("message") or "").strip()
            target = get_listing_or_404(conn, listing_id)
            offered = get_listing_or_404(conn, offered_id)
            if target["user_id"] == user["id"]:
                raise ApiError(400, "You cannot trade for your own listing")
            if offered["user_id"] != user["id"]:
                raise ApiError(400, "offered_listing_id must be your own listing")
            if target["status"] != "active" or offered["status"] != "active":
                raise ApiError(409, "Both listings must be active to trade")
            duplicate = conn.execute(
                "SELECT 1 FROM trades WHERE listing_id = ? AND offered_listing_id = ? "
                "AND from_user_id = ? AND to_user_id = ? AND status = 'pending'",
                (listing_id, offered_id, user["id"], target["user_id"]),
            ).fetchone()
            if duplicate:
                raise ApiError(409, "A pending trade for these listings already exists")
            stamp = now()
            with write_tx(conn):
                cur = conn.execute(
                    "INSERT INTO trades (listing_id, offered_listing_id, from_user_id, "
                    "to_user_id, message, status, created_at, updated_at) "
                    "VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)",
                    (listing_id, offered_id, user["id"], target["user_id"], message, stamp, stamp),
                )
            trade = conn.execute("SELECT * FROM trades WHERE id = ?", (cur.lastrowid,)).fetchone()
            return ok(self, trade_json(conn, trade), 201)
        if method == "GET":
            user = require_auth(self, conn)
            rows = conn.execute(
                "SELECT * FROM trades WHERE from_user_id = ? OR to_user_id = ? ORDER BY id DESC",
                (user["id"], user["id"]),
            ).fetchall()
            return ok(self, [trade_json(conn, row) for row in rows])

    match = re.fullmatch(r"/api/trades/(\d+)", path)
    if match and method == "PATCH":
        user = require_auth(self, conn)
        trade_id = int(match.group(1))
        trade = conn.execute("SELECT * FROM trades WHERE id = ?", (trade_id,)).fetchone()
        if trade is None:
            raise ApiError(404, "Trade not found")
        action = str(read_json(self).get("action") or "").lower()
        if action not in ("accept", "decline", "cancel"):
            raise ApiError(400, "action must be accept, decline or cancel")
        if trade["status"] != "pending":
            raise ApiError(409, "This trade is no longer pending")
        final_status = {"accept": "accepted", "decline": "declined", "cancel": "cancelled"}[action]
        if action in ("accept", "decline"):
            if user["id"] != trade["to_user_id"]:
                raise ApiError(403, "Only the recipient can accept or decline a trade")
        elif user["id"] != trade["from_user_id"]:
            raise ApiError(403, "Only the sender can cancel a trade")
        stamp = now()
        with write_tx(conn):
            if action == "accept":
                conn.execute(
                    "UPDATE listings SET status = 'traded', updated_at = ? WHERE id IN (?, ?)",
                    (stamp, trade["listing_id"], trade["offered_listing_id"]),
                )
                conn.execute(
                    "UPDATE trades SET status = 'declined', updated_at = ? WHERE status = 'pending' "
                    "AND id != ? AND ((listing_id = ? OR listing_id = ?) "
                    "OR (offered_listing_id = ? OR offered_listing_id = ?))",
                    (
                        stamp,
                        trade_id,
                        trade["listing_id"],
                        trade["offered_listing_id"],
                        trade["listing_id"],
                        trade["offered_listing_id"],
                    ),
                )
            conn.execute(
                "UPDATE trades SET status = ?, updated_at = ? WHERE id = ?",
                (final_status, stamp, trade_id),
            )
        updated = conn.execute("SELECT * FROM trades WHERE id = ?", (trade_id,)).fetchone()
        return ok(self, trade_json(conn, updated))

    # ---- Conversations and messages ---------------------------------------
    if path == "/api/conversations":
        if method == "GET":
            user = require_auth(self, conn)
            rows = conn.execute(
                "SELECT * FROM conversations WHERE user1_id = ? OR user2_id = ? "
                "ORDER BY updated_at DESC, id DESC",
                (user["id"], user["id"]),
            ).fetchall()
            return ok(self, [conversation_json(conn, row, user["id"]) for row in rows])
        if method == "POST":
            user = require_auth(self, conn)
            data = read_json(self)
            listing_id = parse_int(data.get("listing_id"), "listing_id", minimum=1)
            recipient_id = parse_int(data.get("recipient_id"), "recipient_id", minimum=1)
            get_listing_or_404(conn, listing_id)
            recipient = conn.execute(
                "SELECT id FROM users WHERE id = ?", (recipient_id,)
            ).fetchone()
            if recipient is None:
                raise ApiError(404, "Recipient not found")
            if recipient_id == user["id"]:
                raise ApiError(400, "You cannot message yourself")
            first, second = sorted((user["id"], recipient_id))
            existing = conn.execute(
                "SELECT * FROM conversations WHERE listing_id = ? AND user1_id = ? AND user2_id = ?",
                (listing_id, first, second),
            ).fetchone()
            if existing is None:
                stamp = now()
                with write_tx(conn):
                    cur = conn.execute(
                        "INSERT INTO conversations (listing_id, user1_id, user2_id, created_at, updated_at) "
                        "VALUES (?, ?, ?, ?, ?)",
                        (listing_id, first, second, stamp, stamp),
                    )
                conversation_id = cur.lastrowid
                existing = conn.execute(
                    "SELECT * FROM conversations WHERE id = ?", (conversation_id,)
                ).fetchone()
            return ok(self, conversation_json(conn, existing, user["id"]), 201)

    match = re.fullmatch(r"/api/conversations/(\d+)/messages", path)
    if match:
        user = require_auth(self, conn)
        conversation_id = int(match.group(1))
        conversation = get_conversation_or_404(conn, conversation_id)
        require_participant(conversation, user["id"])
        if method == "GET":
            with write_tx(conn):
                conn.execute(
                    "UPDATE messages SET read_at = ? WHERE conversation_id = ? "
                    "AND sender_id != ? AND read_at IS NULL",
                    (now(), conversation_id, user["id"]),
                )
            rows = conn.execute(
                "SELECT * FROM messages WHERE conversation_id = ? ORDER BY id ASC",
                (conversation_id,),
            ).fetchall()
            return ok(self, [message_json(row) for row in rows])
        if method == "POST":
            body = str(read_json(self).get("body") or "").strip()
            if not 1 <= len(body) <= 2000:
                raise ApiError(400, "body must be 1-2000 characters")
            stamp = now()
            with write_tx(conn):
                cur = conn.execute(
                    "INSERT INTO messages (conversation_id, sender_id, body, created_at, read_at) "
                    "VALUES (?, ?, ?, ?, NULL)",
                    (conversation_id, user["id"], body, stamp),
                )
                conn.execute(
                    "UPDATE conversations SET updated_at = ? WHERE id = ?",
                    (stamp, conversation_id),
                )
            message = conn.execute(
                "SELECT * FROM messages WHERE id = ?", (cur.lastrowid,)
            ).fetchone()
            return ok(self, message_json(message), 201)

    # ---- Admin ------------------------------------------------------------
    if path == "/api/admin/stats" and method == "GET":
        require_admin(self, conn)
        stats = {
            "users": conn.execute("SELECT COUNT(*) FROM users").fetchone()[0],
            "listings": conn.execute(
                "SELECT COUNT(*) FROM listings WHERE status != 'removed'"
            ).fetchone()[0],
            "orders": conn.execute("SELECT COUNT(*) FROM orders").fetchone()[0],
            "trades": conn.execute("SELECT COUNT(*) FROM trades").fetchone()[0],
            "open_reports": conn.execute(
                "SELECT COUNT(*) FROM reports WHERE status = 'open'"
            ).fetchone()[0],
        }
        return ok(self, stats)

    if path == "/api/admin/listings" and method == "GET":
        require_admin(self, conn)
        rows = conn.execute("SELECT * FROM listings ORDER BY id DESC").fetchall()
        items = []
        for row in rows:
            item = listing_json(conn, row, full=True)
            item["owner"] = seller_json(conn, row["user_id"])
            items.append(item)
        return ok(self, items)

    match = re.fullmatch(r"/api/admin/listings/(\d+)", path)
    if match and method == "PATCH":
        require_admin(self, conn)
        listing_id = int(match.group(1))
        get_listing_or_404(conn, listing_id)
        status = str(read_json(self).get("status") or "")
        if status not in ("active", "sold", "traded", "removed"):
            raise ApiError(400, "Invalid listing status")
        with write_tx(conn):
            conn.execute(
                "UPDATE listings SET status = ?, updated_at = ? WHERE id = ?",
                (status, now(), listing_id),
            )
        if status == "removed":
            remove_upload_files(image_urls(conn, listing_id))
            with write_tx(conn):
                conn.execute(
                    "DELETE FROM listing_images WHERE listing_id = ?", (listing_id,)
                )
        return ok(self, listing_json(conn, get_listing(conn, listing_id), full=True))

    if path == "/api/admin/users" and method == "GET":
        require_admin(self, conn)
        rows = conn.execute("SELECT * FROM users ORDER BY id ASC").fetchall()
        return ok(self, [user_json(row) for row in rows])

    if path == "/api/admin/reports" and method == "GET":
        require_admin(self, conn)
        rows = conn.execute("SELECT * FROM reports ORDER BY id DESC").fetchall()
        items = []
        for row in rows:
            listing = get_listing(conn, row["listing_id"])
            reporter = conn.execute(
                "SELECT name FROM users WHERE id = ?", (row["reporter_id"],)
            ).fetchone()
            items.append(
                {
                    "id": row["id"],
                    "listing_id": row["listing_id"],
                    "listing_title": listing["title"] if listing else "Removed listing",
                    "reporter_id": row["reporter_id"],
                    "reporter_name": reporter["name"] if reporter else "Unknown",
                    "reason": row["reason"],
                    "status": row["status"],
                    "created_at": row["created_at"],
                }
            )
        return ok(self, items)

    match = re.fullmatch(r"/api/admin/reports/(\d+)", path)
    if match and method == "PATCH":
        require_admin(self, conn)
        report_id = int(match.group(1))
        report = conn.execute("SELECT * FROM reports WHERE id = ?", (report_id,)).fetchone()
        if report is None:
            raise ApiError(404, "Report not found")
        status = str(read_json(self).get("status") or "")
        if status not in ("open", "resolved"):
            raise ApiError(400, "status must be open or resolved")
        with write_tx(conn):
            conn.execute("UPDATE reports SET status = ? WHERE id = ?", (status, report_id))
        updated = conn.execute("SELECT * FROM reports WHERE id = ?", (report_id,)).fetchone()
        return ok(
            self,
            {
                "id": updated["id"],
                "listing_id": updated["listing_id"],
                "reason": updated["reason"],
                "status": updated["status"],
                "created_at": updated["created_at"],
            },
        )

    return fail(self, 404, "API route not found")


# ---------------------------------------------------------------------------
# Static file serving
# ---------------------------------------------------------------------------


def static_error(self, status, message):
    body = f"<h1>{status}</h1><p>{html.escape(message)}</p>".encode("utf-8")
    self.send_response(status)
    self.send_header("Content-Type", "text/html; charset=utf-8")
    self.send_header("Content-Length", str(len(body)))
    self.send_header("Cache-Control", "no-store")
    send_security_headers(self, "text/html")
    self.end_headers()
    if self.command != "HEAD":
        self.wfile.write(body)


def serve_static(self, path):
    if self.command not in ("GET", "HEAD"):
        return static_error(self, 405, "Method not allowed")
    if path in ("", "/"):
        path = "/index.html"
    decoded = unquote(path)
    if "\x00" in decoded or decoded.startswith("//"):
        return static_error(self, 404, "Not found")
    segments = re.split(r"[/\\]", decoded)
    for segment in segments:
        if segment == ".." or (segment.startswith(".") and segment != ""):
            return static_error(self, 404, "Not found")
    relative = decoded.lstrip("/")
    if not relative:
        return static_error(self, 404, "Not found")
    lowered = relative.lower()
    if (
        lowered == "server.py"
        or lowered.startswith("data/")
        or "/data/" in f"/{lowered}"
        or lowered.endswith(".db")
        or lowered.endswith(".db-wal")
        or lowered.endswith(".db-shm")
    ):
        return static_error(self, 404, "Not found")
    try:
        target = os.path.realpath(os.path.join(str(ROOT), relative.replace("/", os.sep)))
        root_real = os.path.realpath(str(ROOT))
        if os.path.commonpath([root_real, target]) != root_real:
            return static_error(self, 404, "Not found")
    except (ValueError, OSError):
        return static_error(self, 404, "Not found")
    if not os.path.isfile(target):
        return static_error(self, 404, "Not found")
    suffix = os.path.splitext(target)[1].lower()
    content_type = MIME_TYPES.get(suffix, mimetypes.guess_type(target)[0] or "application/octet-stream")
    try:
        with open(target, "rb") as handle:
            body = handle.read()
    except OSError:
        return static_error(self, 500, "Could not read file")
    if content_type.startswith("text/html") and SITE_URL_PLACEHOLDER.encode() in body:
        body = body.replace(SITE_URL_PLACEHOLDER.encode(), PUBLIC_BASE_URL.encode())
    self.send_response(200)
    self.send_header("Content-Type", content_type)
    self.send_header("Content-Length", str(len(body)))
    self.send_header(
        "Cache-Control", "no-cache" if content_type.startswith("text/html") else "public, max-age=86400"
    )
    send_security_headers(self, content_type)
    self.end_headers()
    if self.command != "HEAD":
        self.wfile.write(body)


# ---------------------------------------------------------------------------
# SEO: robots.txt and sitemap.xml (generated from the deployed base URL)
# ---------------------------------------------------------------------------

PUBLIC_PAGES = (
    ("index.html", "weekly", "1.0"),
    ("about.html", "monthly", "0.7"),
    ("services.html", "monthly", "0.8"),
    ("contact.html", "monthly", "0.6"),
    ("market.html", "weekly", "0.9"),
    ("browse.html", "daily", "0.9"),
    ("sell.html", "monthly", "0.7"),
)
PRIVATE_PATHS = (
    "/api/", "/admin.html", "/dashboard.html", "/messages.html",
    "/checkout.html", "/auth.html", "/signup.html", "/data/",
    "/uploads/", "/__pycache__/",
)


def robots_txt():
    lines = ["User-agent: *", "Allow: /"]
    lines.extend("Disallow: " + path for path in PRIVATE_PATHS)
    lines.append("Sitemap: " + PUBLIC_BASE_URL + "/sitemap.xml")
    return "\n".join(lines) + "\n"


def sitemap_xml():
    today = datetime.now(timezone.utc).date().isoformat()
    entries = []
    for name, frequency, priority in PUBLIC_PAGES:
        url = html.escape(PUBLIC_BASE_URL + "/" + name, quote=True)
        entries.append(
            "  <url><loc>{url}</loc><lastmod>{today}</lastmod>"
            "<changefreq>{frequency}</changefreq><priority>{priority}</priority></url>".format(
                url=url, today=today, frequency=frequency, priority=priority
            )
        )
    return (
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n'
        + "\n".join(entries)
        + "\n</urlset>\n"
    )


def send_text(self, text, content_type):
    body = text.encode("utf-8")
    self.send_response(200)
    self.send_header("Content-Type", content_type)
    self.send_header("Content-Length", str(len(body)))
    self.send_header("Cache-Control", "public, max-age=3600")
    send_security_headers(self)
    self.end_headers()
    if self.command != "HEAD":
        self.wfile.write(body)


# ---------------------------------------------------------------------------
# Request handler
# ---------------------------------------------------------------------------


class MarketplaceHandler(BaseHTTPRequestHandler):
    server_version = "MarketplaceBackend/1.0"
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        print(f"[{self.log_date_time_string()}] {self.address_string()} {fmt % args}")

    def do_GET(self):
        self.dispatch("GET")

    def do_POST(self):
        self.dispatch("POST")

    def do_PATCH(self):
        self.dispatch("PATCH")

    def do_DELETE(self):
        self.dispatch("DELETE")

    def do_HEAD(self):
        self.dispatch("HEAD")

    def do_OPTIONS(self):
        self.send_response(204)
        self.send_header("Access-Control-Allow-Origin", SITE_ORIGIN)
        self.send_header("Access-Control-Allow-Methods", "GET, POST, PATCH, DELETE, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, Stripe-Signature")
        self.send_header("Access-Control-Max-Age", "86400")
        self.send_header("Content-Length", "0")
        send_security_headers(self)
        self.end_headers()

    def dispatch(self, method):
        try:
            parts = urlsplit(self.path)
            path = unquote(parts.path)
            if path.startswith("/api/"):
                conn = db()
                try:
                    handle_api(self, method, path, parse_qs(parts.query, keep_blank_values=True), conn)
                finally:
                    conn.close()
            elif path == "/robots.txt":
                send_text(self, robots_txt(), "text/plain; charset=utf-8")
            elif path == "/sitemap.xml":
                send_text(self, sitemap_xml(), "application/xml; charset=utf-8")
            else:
                serve_static(self, path)
        except ApiError as exc:
            try:
                fail(self, exc.status, exc.message)
            except Exception:
                pass
        except (BrokenPipeError, ConnectionResetError):
            pass
        except Exception as exc:
            try:
                if urlsplit(self.path).path.startswith("/api/"):
                    fail(self, 500, f"Internal server error: {exc}")
                else:
                    static_error(self, 500, "Internal server error")
            except Exception:
                pass
            print(f"[ERROR] {type(exc).__name__}: {exc}")


class MarketplaceServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True


# ---------------------------------------------------------------------------
# Startup
# ---------------------------------------------------------------------------

import urllib.request as urllib_request  # noqa: E402  (used by Stripe helper)


def main():
    init_db()
    server = MarketplaceServer((HOST, PORT), MarketplaceHandler)
    print("=" * 62)
    print(f"Marketplace running at {PUBLIC_BASE_URL}")
    print(f"Database: {DB_PATH}")
    print("Demo accounts (password = username prefix + 1234):")
    print("  demo@example.com   / demo1234")
    print("  seller@example.com / seller1234")
    print("  admin@example.com  / admin1234  (administrator)")
    print(f"Stripe payments: {'ENABLED' if STRIPE_SECRET_KEY else 'disabled (demo mode)'}")
    print("Press Ctrl+C to stop.")
    print("=" * 62)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nShutting down...")
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
