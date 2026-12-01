# Meridian — studio site + marketplace

This folder contains two things:

1. **The original four-page studio website** — `index.html`, `about.html`, `services.html`, `contact.html`
2. **A working marketplace** — buy, sell, and exchange products with real accounts, a SQLite database, orders, trade offers, messaging, and admin moderation

The marketplace front end is plain HTML/CSS/JavaScript. The backend is a single Python file using only the standard library, so there is nothing to install.

## Links

- **GitHub repository:** https://github.com/qsannatan/meridian-marketplace
- **Website (local server):** http://localhost:8000/index.html
- **Marketplace (local server):** http://localhost:8000/market.html

## Run it

From this folder:

```powershell
python server.py
```

Then open:

- Marketplace: `http://localhost:8000/market.html`
- Studio site: `http://localhost:8000/index.html`
- Admin: `http://localhost:8000/admin.html`

Opening the HTML files directly with `file://` will show a warning — the marketplace needs the local server because it talks to the API.

## Demo accounts

| Email | Password | Role |
| --- | --- | --- |
| `demo@example.com` | `demo1234` | Buyer / seller |
| `seller@example.com` | `seller1234` | Seller |
| `admin@example.com` | `admin1234` | Administrator |

The database is seeded with 14 sample listings on first run.

## What works

- **Accounts** — a dedicated **signup portal** (`signup.html`) with inline validation and icons, plus login/logout, password hashing (PBKDF2) and server-side sessions in an HttpOnly cookie. “Create account” on the login page redirects to the portal.
- **Browse & search** — keyword search, category, type, condition, price range, sorting, pagination. The home search has a **Filters** button that reveals advanced options, and the browse page has a **Filters** toggle with an active-filter count.
- **Sell** — “Sell an item” opens the dedicated `sell.html` form; at least one product photo is compulsory (up to 6 images stored in `uploads/`), plus edit, mark sold/traded, remove. Sample listing art uses decorative category icons instead of product-name placeholders.
- **Product specifications** — add up to 24 “Label: value” details when selling (with a live counter); buyers expand them from a toggle on the listing page. The item description now sits directly beneath the main photo.
- **Buy** — a dedicated `checkout.html` page opens from “Buy now”, with an animated order form, payment icons and six payment options (Card, PayPal, Apple Pay, Google Pay, Bank transfer, Cash on delivery). Orders are tracked from paid → shipped → completed.
- **Exchange** — propose a trade using one of your own listings; the owner can accept or decline
- **Messages** — conversation threads tied to a listing, with unread indicators
- **Reports & admin** — report a listing; admins can moderate listings, resolve reports, and view users/stats
- **Animated chatbot (Merid.)** — a friendly assistant appears on every page (studio and marketplace) with a pulsing launcher, sliding panel, typing animation and quick replies. It can search live listings and answer questions about selling, trades, payments, accounts and the studio.
- **Icon-rich UI** — animated eyebrow icons on every page section, feature icons on cards, payment icons in checkout, and category icons on sample listing art (no product-name placeholders)
- **Contact form** — `contact.html` posts through Formspree; `sell.html` and `signup.html` also send Formspree notifications after publishing/signup (listings and accounts are still stored in the database) (`https://formspree.io/f/moedzenw`) using vanilla JS AJAX, with the existing field validation, inline errors, honeypot and success/error status messages. The form also has a plain HTML `action`/`method` fallback.

## Payments

“Buy now” opens the dedicated **checkout page** (`checkout.html?id=…`) with an order summary and an icon-backed form. The shopper chooses from **Card, PayPal, Apple Pay, Google Pay, Bank transfer, or Cash on delivery**. The chosen method is stored with the order and shown in the dashboard. “Sell an item” opens the separate listing form at `sell.html`.

By default the site runs in **demo payment mode**: choosing any option immediately creates a paid test order and shows a confirmation. No real money moves. When Stripe keys are configured, **Card** uses real Stripe Checkout; the other five options remain manual/demo records.

To enable real Stripe Checkout, set environment variables before starting the server:

```powershell
$env:STRIPE_SECRET_KEY = "sk_test_..."
$env:STRIPE_WEBHOOK_SECRET = "whsec_..."
$env:PUBLIC_BASE_URL = "http://localhost:8000"
python server.py
```

Then point a Stripe webhook (forwarding `checkout.session.completed`) at:

```
http://localhost:8000/api/stripe/webhook
```

For local webhook testing you can use the Stripe CLI to forward events. Orders move from `awaiting_payment` to `paid` only after a verified webhook arrives.

## Files

```
mysitekb/
├── server.py             Python backend + static file server
├── index.html            Studio home
├── about.html            Studio about
├── services.html         Studio services
├── contact.html          Studio contact
├── market.html           Marketplace home
├── browse.html           Search and filters
├── listing.html          Listing detail
├── checkout.html         Payment form (opens after Buy now)
├── sell.html             Create a listing (opens after Sell an item)
├── auth.html             Login (Create account redirects to signup)
├── signup.html           Signup portal with validation
├── dashboard.html        Listings, orders, trades, profile
├── messages.html         Inbox
├── admin.html            Admin moderation
├── css/
│   ├── style.css         Shared studio styles
│   ├── market.css        Marketplace styles
│   └── chatbot.css       Animated assistant styles
├── js/
│   ├── main.js           Studio interactions
│   ├── market.js         Marketplace front-end app
│   └── chatbot.js        Animated assistant app
├── favicon.svg           Brand favicon
├── assets/og-image.png   Social-sharing preview image
├── data/marketplace.db   SQLite database (created on first run)
└── uploads/              Listing images (created on first run)
```

## API

All API responses use `{ "ok": true, "data": ... }` or `{ "ok": false, "error": "..." }`.

Main endpoints:

- `GET /api/health`, `GET /api/categories`
- `GET/POST /api/listings`, `GET/PATCH/DELETE /api/listings/<id>`
- `POST /api/listings/<id>/buy`, `POST /api/listings/<id>/report`
- `GET /api/me/listings`
- `POST /api/auth/register`, `POST /api/auth/login`, `POST /api/auth/logout`, `GET /api/auth/me`
- `GET/PATCH /api/orders`, `GET/PATCH /api/trades`
- `GET/POST /api/conversations`, `GET/POST /api/conversations/<id>/messages`
- `GET /api/admin/stats`, `/listings`, `/users`, `/reports` and matching `PATCH` routes

## SEO

- Every page has a unique title, meta description, canonical URL, Open Graph/Twitter tags, a theme colour and a favicon. `__SITE_URL__` in the HTML is replaced with `PUBLIC_BASE_URL` when the server sends the page, so canonical and social URLs always match the deployed domain.
- `robots.txt` and `sitemap.xml` are generated from `PUBLIC_BASE_URL`. Private/transactional pages (`admin`, `dashboard`, `messages`, `checkout`, `auth`, `signup`) are `noindex, follow`; public pages are listed in the sitemap.
- `index.html` and `market.html` include JSON-LD structured data (Organization/WebSite and a sitemap `SearchAction`). Listing pages generate a Product/Offer block plus a listing-specific title, description, canonical and social image at runtime.
- Static assets are cached for a day; HTML is served with `no-cache` so content updates appear immediately.

## Deploying

Set the public origin before starting the server so cookies, canonical URLs, the sitemap and Stripe redirects all use the right domain:

```powershell
$env:HOST = "0.0.0.0"
$env:PORT = "8000"
$env:PUBLIC_BASE_URL = "https://market.example.com"
python server.py
```

The server sends `X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`, `Permissions-Policy`, a Content-Security-Policy and a same-origin CORS policy. Session cookies gain the `Secure` flag automatically when `PUBLIC_BASE_URL` is HTTPS.

Still recommended before a high-traffic launch: HTTPS termination at a reverse proxy, rate limiting on auth endpoints, email verification, CSRF tokens for cookie-based writes, stronger upload scanning, and a process manager. Payments require Stripe live keys and webhook verification (already implemented).
