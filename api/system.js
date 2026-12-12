const fs = require("fs");
const path = require("path");

function sendNoCachePage(publicPath, res, fileName) {
  res.set("Cache-Control", "no-store, no-cache, must-revalidate, private");
  res.set("Pragma", "no-cache");
  res.set("Expires", "0");
  res.sendFile(path.join(publicPath, fileName));
}

function escapeHtml(value) {
  return String(value || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function hexColorValue(value) {
  const hex = String(value || "").trim().toLowerCase();
  return /^#[0-9a-f]{6}$/.test(hex) ? hex : "";
}

function httpUrlValue(value) {
  const url = String(value || "").trim();
  return /^https?:\/\/\S+$/i.test(url) ? url : "";
}

function hexToRgb(hex) {
  const value = hexColorValue(hex) || "#246bfe";
  return [1, 3, 5].map((offset) => parseInt(value.slice(offset, offset + 2), 16));
}

const defaultLogo = `<svg viewBox="0 0 512 476" aria-hidden="true">
        <g>
          <polygon fill="#6fb2f3" points="90.98 200.38 169.87 164.38 248.51 200.38 170.89 238 90.98 200.38"/>
          <polygon fill="#1b82e5" points="248.51 275.45 169.74 311.4 170.89 238 248.51 200.38 248.51 275.45"/>
          <polygon fill="#268aeb" points="169.74 90.85 169.87 164.38 248.51 200.38 248.51 128.13 169.74 90.85"/>
          <polygon fill="#6fb2f3" points="248.51 54.34 169.74 90.85 248.51 128.13 327.91 90.85 248.51 54.34"/>
          <polygon fill="#4ea3f5" points="327.91 164.38 327.91 90.85 248.51 128.13 248.51 200.38 327.91 164.38"/>
          <polygon fill="#0979e6" points="327.91 237.5 327.91 164.38 248.51 200.38 248.51 275.45 327.91 237.5"/>
          <polygon fill="#6fb2f3" points="327.91 90.85 406.04 128.13 327.91 164.38 327.91 90.85"/>
          <polygon fill="#05539e" points="406.04 201.19 406.04 128.13 327.91 164.38 327.91 237.5 406.04 201.19"/>
          <polygon fill="#268aeb" points="169.74 311.4 170.89 238 90.98 200.38 90.98 273.91 169.74 311.4"/>
        </g>
      </svg>
      <span>SaaShup</span>`;

// Branding images are referenced by the app's own /branding-assets/ path. This page is served by
// Traefik as the fallback for hosts that match no router, so the browser rendering it has no other
// working route on that host: a relative (or same-host) image URL would just loop back into the
// same fallback instead of loading the image. When the app's own public URL is known (derived from
// OIDC_REDIRECT_URI), build an absolute URL to it instead; otherwise inline the file as a data URI
// so the browser doesn't need a second request at all.
function inlinedBrandingAsset(dataPath, storedPath) {
  const match = /^\/branding-assets\/([a-f0-9]{12}-(?:logo|bg)\.webp)(?:\?.*)?$/.exec(String(storedPath || "").trim());
  if (!match) return "";
  try {
    const buffer = fs.readFileSync(path.join(dataPath, "branding", match[1]));
    return `data:image/webp;base64,${buffer.toString("base64")}`;
  } catch {
    return "";
  }
}

function resolvedBrandingAsset(publicBaseUrl, dataPath, storedPath, assets = {}) {
  const stored = String(storedPath || "").trim();
  if (!stored) return "";
  if (publicBaseUrl) return `${publicBaseUrl}${stored}`;
  const match = /^\/branding-assets\/([a-f0-9]{12}-(?:logo|bg)\.webp)(?:\?.*)?$/.exec(stored);
  if (match && assets[match[1]]) return `data:image/webp;base64,${assets[match[1]]}`;
  return inlinedBrandingAsset(dataPath, stored);
}

function renderError404Html(publicPath, dataPath, publicBaseUrl, branding) {
  const data = branding && typeof branding === "object" ? branding : {};
  const accent = hexColorValue(data.brand_primary) || "#246bfe";
  const href = httpUrlValue(data.brand_url) || "https://saashup.com";
  const logo = resolvedBrandingAsset(publicBaseUrl, dataPath, data.brand_logo, data._assets);
  const footer = String(data.brand_footer || "").trim();
  const background = resolvedBrandingAsset(publicBaseUrl, dataPath, data.brand_background, data._assets);

  const logoHtml = logo
    ? `<img src="${escapeHtml(logo)}" alt="Logo">`
    : defaultLogo;
  const footerHtml = footer ? `<p class="footer">${escapeHtml(footer)}</p>` : "";
  const [r, g, b] = hexToRgb(accent);
  const bodyBackground = background
    ? `url("${background}") center / cover no-repeat, #f4f7fb`
    : `radial-gradient(circle at top left, rgba(${r}, ${g}, ${b}, 0.12), transparent 32rem), #f4f7fb`;

  return fs.readFileSync(path.join(publicPath, "error-404.html"), "utf8")
    .replace("__BODY_BACKGROUND__", bodyBackground)
    .replace("__ACCENT_COLOR__", accent)
    .replace("__BRAND_HREF__", escapeHtml(href))
    .replace("__BRAND_LOGO__", logoHtml)
    .replace("__FOOTER__", footerHtml);
}

function registerSystemRoutes(app, {
  authUserFromRequest,
  dataPath,
  oidcAuth,
  packageJson,
  publicBaseUrl,
  publicPath,
  readState,
  requireAdmin,
  isAdminAllowed,
  canCreatePublicImage,
  brandingStore,
}) {
  app.use(oidcAuth.attachUser);

  app.get("/session/user", (req, res) => {
    const user = authUserFromRequest(req);
    res.json({
      ...user,
      admin: Boolean(isAdminAllowed?.(req)),
      public_image: Boolean(canCreatePublicImage?.(req)),
    });
  });
  app.get("/login", (req, res, next) => Promise.resolve(oidcAuth.login(req, res)).catch(next));
  app.get("/oidc/callback", oidcAuth.callback);
  app.get("/logout", (req, res, next) => Promise.resolve(oidcAuth.logout(req, res)).catch(next));
  app.get("/version", (req, res) => res.json({ name: packageJson.name, version: packageJson.version }));
  app.get("/api/error-pages/404", async (req, res) => {
    const state = brandingStore ? await brandingStore.read().catch(() => ({})) : readState();
    const brandingName = String(state.error_page_branding || "").trim();
    const branding = brandingName ? { ...(state.brandings || {})[brandingName], _assets: state.assets || {} } : null;
    res.status(404).type("html").send(renderError404Html(publicPath, dataPath, publicBaseUrl, branding));
  });

  app.get("/admin", oidcAuth.loginRequired, requireAdmin, (req, res) => res.sendFile(path.join(publicPath, "admin.html")));
  app.get("/admin.html", oidcAuth.loginRequired, requireAdmin, (req, res) => res.sendFile(path.join(publicPath, "admin.html")));
  app.get("/order", oidcAuth.loginRequired, (req, res) => res.sendFile(path.join(publicPath, "order.html")));
  app.get("/assistant", oidcAuth.loginRequired, (req, res) => sendNoCachePage(publicPath, res, "assistant.html"));
  app.get("/assistant.html", oidcAuth.loginRequired, (req, res) => sendNoCachePage(publicPath, res, "assistant.html"));
  app.get("/enroll", (req, res, next) => {
    if (oidcAuth.rejectInvalidBearer?.(req, res)) return;
    const user = authUserFromRequest(req);
    if (oidcAuth.enabled && !user.email && !user.user && !user.name) return oidcAuth.loginRequired(req, res, next);
    if (canCreatePublicImage?.(req) || isAdminAllowed?.(req)) return next();
    res.status(403).sendFile(path.join(publicPath, "forbidden.html"));
  }, (req, res) => sendNoCachePage(publicPath, res, "enroll.html"));
  app.get("/enroll.html", (req, res, next) => {
    if (oidcAuth.rejectInvalidBearer?.(req, res)) return;
    const user = authUserFromRequest(req);
    if (oidcAuth.enabled && !user.email && !user.user && !user.name) return oidcAuth.loginRequired(req, res, next);
    if (canCreatePublicImage?.(req) || isAdminAllowed?.(req)) return next();
    res.status(403).sendFile(path.join(publicPath, "forbidden.html"));
  }, (req, res) => sendNoCachePage(publicPath, res, "enroll.html"));
  app.get("/", oidcAuth.loginRequired, (req, res) => sendNoCachePage(publicPath, res, "catalog.html"));
  app.get("/catalog", oidcAuth.loginRequired, (req, res) => sendNoCachePage(publicPath, res, "catalog.html"));
  app.get("/catalog.html", oidcAuth.loginRequired, (req, res) => sendNoCachePage(publicPath, res, "catalog.html"));
}

module.exports = { registerSystemRoutes, renderError404Html };
