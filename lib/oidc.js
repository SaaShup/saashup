const crypto = require("crypto");
const { fetch } = require("undici");

let oidcFetch = fetch;

function setOidcFetchForTests(fetchImpl) {
  oidcFetch = fetchImpl || fetch;
}

function base64url(input) {
  return Buffer.from(input).toString("base64url");
}

function randomToken(bytes = 32) {
  return crypto.randomBytes(bytes).toString("base64url");
}

function parseCookies(header = "") {
  return String(header || "")
    .split(";")
    .map((part) => part.trim())
    .filter(Boolean)
    .reduce((cookies, part) => {
      const index = part.indexOf("=");
      if (index === -1) return cookies;
      cookies[decodeURIComponent(part.slice(0, index))] = decodeURIComponent(part.slice(index + 1));
      return cookies;
    }, {});
}

function cookie(name, value, {
  httpOnly = true,
  maxAge,
  path = "/",
  sameSite = "Lax",
  secure = false,
} = {}) {
  const parts = [`${encodeURIComponent(name)}=${encodeURIComponent(value)}`, `Path=${path}`, `SameSite=${sameSite}`];
  if (httpOnly) parts.push("HttpOnly");
  if (secure) parts.push("Secure");
  if (maxAge !== undefined) parts.push(`Max-Age=${maxAge}`);
  return parts.join("; ");
}

function appendCookie(res, value) {
  const current = res.getHeader("Set-Cookie");
  if (!current) return res.setHeader("Set-Cookie", value);
  res.setHeader("Set-Cookie", Array.isArray(current) ? [...current, value] : [current, value]);
}

function sign(value, secret) {
  return crypto.createHmac("sha256", secret).update(value).digest("base64url");
}

function safeReturnTo(value) {
  const text = String(value || "/");
  if (!text.startsWith("/") || text.startsWith("//")) return "/";
  return text;
}

function safeProvider(value) {
  return typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(value) ? value : "";
}

function userFromClaims(claims = {}) {
  const email = claims.email || "";
  const user = claims.preferred_username || claims.username || email || claims.sub || "";
  const name = claims.name || claims.preferred_username || user || email;
  return { user, email, name };
}

function createOidcAuth({
  clientId,
  clientSecret,
  bearerAudience,
  enabled,
  issuerUrl,
  redirectUri,
  sessionSecret,
  secureCookies,
} = {}) {
  const isEnabled = Boolean(enabled && issuerUrl && clientId && clientSecret && redirectUri);
  const sessions = new Map();
  const states = new Map();
  const sessionCookie = "saashup_session";
  const stateCookie = "saashup_oidc_state";
  const secret = sessionSecret || randomToken(32);
  const secure = secureCookies === undefined ? String(redirectUri || "").startsWith("https://") : Boolean(secureCookies);
  let discoveryPromise;
  let bearerKeyPromise;

  async function discovery() {
    if (!discoveryPromise) {
      const url = `${String(issuerUrl).replace(/\/+$/, "")}/.well-known/openid-configuration`;
      discoveryPromise = oidcFetch(url).then(async (response) => JSON.parse(await response.text()));
    }
    return discoveryPromise.catch((error) => { discoveryPromise = undefined; throw error; });
  }

  function packSession(id) {
    return `${id}.${sign(id, secret)}`;
  }

  function unpackSession(value) {
    const [id, signature] = String(value || "").split(".");
    if (!id || !signature || sign(id, secret) !== signature) return "";
    return id;
  }

  function clearAuthCookies(res) {
    appendCookie(res, cookie(sessionCookie, "", { maxAge: 0, secure }));
    appendCookie(res, cookie(stateCookie, "", { maxAge: 0, secure }));
  }

  function sessionRecord(req) {
    if (!isEnabled) return null;
    const sessionId = unpackSession(parseCookies(req.headers.cookie)[sessionCookie]);
    if (!sessionId) return null;
    const session = sessions.get(sessionId);
    if (!session || session.expiresAt <= Date.now()) {
      sessions.delete(sessionId);
      return null;
    }
    return session;
  }

  function sessionUser(req) {
    return sessionRecord(req)?.user || null;
  }

  async function verifyBearer(token) {
    if (!bearerAudience) throw new Error("Bearer authentication is not configured");
    const { createRemoteJWKSet, jwtVerify, customFetch } = await import("jose");
    if (!bearerKeyPromise) {
      bearerKeyPromise = discovery().then((metadata) => {
        const uri = metadata.issuer === issuerUrl && metadata.jwks_uri
          ? new URL(metadata.jwks_uri) : invalidOidcMetadata();
        const allowed = uri.protocol === "https:" || (uri.protocol === "http:" && ["localhost", "127.0.0.1", "::1", "[::1]"].includes(uri.hostname));
        return allowed ? createRemoteJWKSet(uri, { [customFetch]: (...args) => oidcFetch(...args), timeoutDuration: 5000 }) : invalidJwksUrl();
      }).catch((error) => { bearerKeyPromise = undefined; throw error; });
    }
    const keySet = await bearerKeyPromise;
    const { payload } = await jwtVerify(token, keySet, {
      issuer: issuerUrl, audience: bearerAudience,
      algorithms: ["RS256"], requiredClaims: ["exp", "sub", "iat"],
    });
    // Keycloak access tokens have typ=Bearer. Do not accept ID tokens.
    if (payload.typ !== "Bearer" || typeof payload.sub !== "string" || !payload.sub) throw new Error("Not a Keycloak access token");
    const user = userFromClaims({ ...payload, email: payload.email_verified === true ? payload.email : "" });
    if (payload.email_verified === true && typeof payload.email === "string" && payload.email.trim()) {
      Object.defineProperty(user, "paymentIdentity", { value: { issuer: issuerUrl, subject: payload.sub, email: payload.email.trim().toLowerCase() }, enumerable: false });
    }
    return user;
  }

  function invalidOidcMetadata() { throw new Error("Invalid OIDC discovery metadata"); }
  function invalidJwksUrl() { throw new Error("Invalid JWKS URL"); }

  function rejectInvalidBearer(req, res) {
    return isEnabled && req.invalidBearer ? rejectBearer(res) : false;
  }

  function rejectBearer(res) {
    res.set("WWW-Authenticate", 'Bearer error="invalid_token"');
    res.status(401).json({ detail: "invalid bearer token" });
    return true;
  }

  async function attachUser(req, res, next) {
    const authorization = String(req.headers.authorization || "");
    return isEnabled && /^Bearer(?:\s|$)/i.test(authorization)
      ? attachBearer(req, next, authorization)
      : attachSession(req, next);
  }

  function invalidAuthorization() {
    throw new Error("Invalid authorization header");
  }

  async function attachBearer(req, next, authorization) {
    try {
      const match = /^Bearer\s+(\S+)$/i.exec(authorization);
      req.authUser = await verifyBearer(match ? match[1] : invalidAuthorization());
      Object.assign(req, req.authUser.paymentIdentity ? { paymentIdentity: req.authUser.paymentIdentity } : {});
      req.bearerAuthenticated = true;
    } catch {
      req.invalidBearer = true;
    }
    return next();
  }

  function attachSession(req, next) {
    const session = sessionRecord(req);
    return session ? attachSessionUser(req, next, session) : next();
  }

  function attachSessionUser(req, next, session) {
    req.authUser = session.user;
    Object.assign(req, session.paymentIdentity ? { paymentIdentity: session.paymentIdentity } : {});
    next();
  }

  function loginRequired(req, res, next) {
    if (rejectInvalidBearer(req, res)) return;
    if (!isEnabled || req.bearerAuthenticated || sessionUser(req)) return next();
    const loginUrl = `/login?rd=${encodeURIComponent(req.originalUrl || "/")}`;
    return req.accepts("html")
      ? res.redirect(loginUrl)
      : res.status(401).json({ detail: "login required", login_url: loginUrl });
  }

  async function login(req, res) {
    return isEnabled ? beginLogin(req, res) : res.redirect(safeReturnTo(req.query.rd));
  }

  async function beginLogin(req, res) {
    // localhost and 127.0.0.1 do not share cookies. Normalize local login to
    // the configured callback host before setting the OIDC state cookie.
    const callback = new URL(redirectUri);
    const provider = safeProvider(req.query.provider);
    const requestHost = String(req.get?.("host") || req.headers?.host || "").toLowerCase();
    const localHosts = new Set(["localhost", "127.0.0.1"]);
    const incoming = /^(localhost|127\.0\.0\.1)(?::\d+)?$/.test(requestHost)
      ? new URL(`http://${requestHost}`) : null;
    if (incoming && localHosts.has(callback.hostname)
      && incoming.host !== callback.host && incoming.port === callback.port) {
      const target = new URL("/login", callback.origin);
      target.searchParams.set("rd", safeReturnTo(req.query.rd));
      if (provider) target.searchParams.set("provider", provider);
      return res.redirect(target.toString());
    }
    const state = randomToken(24);
    const codeVerifier = randomToken(48);
    const codeChallenge = base64url(crypto.createHash("sha256").update(codeVerifier).digest());
    states.set(state, {
      codeVerifier,
      expiresAt: Date.now() + 10 * 60 * 1000,
      returnTo: safeReturnTo(req.query.rd),
    });
    appendCookie(res, cookie(stateCookie, state, { maxAge: 600, secure }));
    const metadata = await discovery();
    const authUrl = new URL(metadata.authorization_endpoint);
    authUrl.searchParams.set("client_id", clientId);
    authUrl.searchParams.set("redirect_uri", redirectUri);
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("scope", "openid email profile");
    if (provider) authUrl.searchParams.set("kc_idp_hint", provider);
    authUrl.searchParams.set("state", state);
    authUrl.searchParams.set("code_challenge", codeChallenge);
    authUrl.searchParams.set("code_challenge_method", "S256");
    res.redirect(authUrl.toString());
  }

  function rejectTokenExchange(response, payload) {
    const error = new Error(payload.error_description || payload.error || "OIDC token exchange failed");
    error.statusCode = response.status;
    throw error;
  }

  async function callback(req, res, next) {
    try {
      const state = String(req.query.state || "");
      const stored = states.get(state);
      states.delete(state);
      const cookieState = parseCookies(req.headers.cookie)[stateCookie];
      if (!isEnabled || !stored || stored.expiresAt <= Date.now() || cookieState !== state) {
        return res.status(400).send("Invalid login state");
      }
      const metadata = await discovery();
      const body = new URLSearchParams({
        grant_type: "authorization_code",
        code: String(req.query.code || ""),
        redirect_uri: redirectUri,
        client_id: clientId,
        client_secret: clientSecret,
        code_verifier: stored.codeVerifier,
      });
      const tokenResponse = await oidcFetch(metadata.token_endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: body.toString(),
      });
      const tokenData = JSON.parse(await tokenResponse.text());
      const tokenPayload = tokenResponse.status < 200 || tokenResponse.status >= 300
        ? rejectTokenExchange(tokenResponse, tokenData)
        : tokenData;
      let claims = {};
      let trustedUserInfo = false;
      if (metadata.userinfo_endpoint && tokenPayload.access_token) {
        const userResponse = await oidcFetch(metadata.userinfo_endpoint, {
          headers: { Authorization: `Bearer ${tokenPayload.access_token}` },
        });
        claims = JSON.parse(await userResponse.text());
        trustedUserInfo = userResponse.ok === true;
      } else {
        claims = tokenPayload.id_token
          ? JSON.parse(Buffer.from(String(tokenPayload.id_token).split(".")[1] || "", "base64url").toString("utf8"))
          : claims;
      }
      const sessionId = randomToken(32);
      sessions.set(sessionId, {
        expiresAt: Date.now() + 12 * 60 * 60 * 1000,
        idToken: tokenPayload.id_token || "",
        user: userFromClaims(claims),
        paymentIdentity: trustedUserInfo && typeof claims.sub === "string" && claims.sub && claims.email_verified === true && typeof claims.email === "string" && claims.email.trim()
          ? { issuer: issuerUrl, subject: claims.sub, email: claims.email.trim().toLowerCase() }
          : null,
      });
      appendCookie(res, cookie(sessionCookie, packSession(sessionId), { maxAge: 12 * 60 * 60, secure }));
      appendCookie(res, cookie(stateCookie, "", { maxAge: 0, secure }));
      res.redirect(stored.returnTo || "/");
    } catch (error) {
      next(error);
    }
  }

  async function logout(req, res) {
    const sessionId = unpackSession(parseCookies(req.headers.cookie)[sessionCookie]);
    const session = sessionId ? sessions.get(sessionId) : undefined;
    sessions.delete(sessionId);
    clearAuthCookies(res);
    const returnTo = safeReturnTo(req.query.rd);
    if (isEnabled) {
      try {
        const metadata = await discovery();
        return metadata.end_session_endpoint
          ? redirectToProviderLogout(res, metadata.end_session_endpoint, session, returnTo)
          : res.redirect(returnTo);
      } catch {}
    }
    res.redirect(returnTo);
  }

  function redirectToProviderLogout(res, endpoint, session, returnTo) {
    const endSessionUrl = new URL(endpoint);
    session?.idToken && endSessionUrl.searchParams.set("id_token_hint", session.idToken);
    endSessionUrl.searchParams.set("client_id", clientId);
    endSessionUrl.searchParams.set("post_logout_redirect_uri", new URL(returnTo, redirectUri).toString());
    return res.redirect(endSessionUrl.toString());
  }

  return {
    attachUser,
    callback,
    enabled: isEnabled,
    login,
    loginRequired,
    rejectInvalidBearer,
    logout,
    sessionUser,
  };
}

module.exports = {
  cookie,
  createOidcAuth,
  parseCookies,
  setOidcFetchForTests,
  userFromClaims,
};
