const { ProxyAgent, fetch } = require("undici");
const { asArray, hostMatchesTag } = require("./docker");

let paashupFetch = fetch;

function paashupAuthHeader(token) {
  const value = String(token || "").trim();
  return /^nbt_[^.]+\..+/.test(value) ? `Bearer ${value}` : `Token ${value}`;
}

class PaaShupClient {
  constructor(config) {
    this.base = String(config.netbox || "").replace(/\/+$/, "");
    this.token = String(config.token || "").trim();
    this.proxy = config.proxy || "";
  }

  async request(method, apiPath, { query = {}, body, expected = [200, 201, 202, 204] } = {}) {
    if (!this.base || !this.token) {
      const error = new Error("PaaShup URL and token are required");
      error.statusCode = 400;
      throw error;
    }

    const url = /^https?:\/\//i.test(apiPath) ? new URL(apiPath) : new URL(`${this.base}/${apiPath.replace(/^\/+/, "")}`);
    if (url.origin !== new URL(this.base).origin) {
      const error = new Error("PaaShup request URL must use the configured origin");
      error.statusCode = 502;
      throw error;
    }
    Object.entries(query).forEach(([key, value]) => {
      for (const item of asArray(value)) {
        if (item !== undefined && item !== null && item !== "") url.searchParams.append(key, item);
      }
    });
    const options = {
      method,
      redirect: "error",
      headers: {
        Accept: "application/json",
        Authorization: paashupAuthHeader(this.token),
      },
    };
    if (body !== undefined) {
      options.headers["Content-Type"] = "application/json";
      options.body = JSON.stringify(body);
    }
    if (this.proxy) options.dispatcher = new ProxyAgent(this.proxy);

    const response = await paashupFetch(url, options);
    const text = await response.text();
    let payload = {};
    try {
      payload = text ? JSON.parse(text) : {};
    } catch {
      payload = text;
    }
    if (!expected.includes(response.status)) {
      const requestPath = `${url.pathname}${url.search || ""}`;
      const error = new Error(`PaaShup request failed ${response.status} ${method} ${requestPath}`);
      error.statusCode = response.status;
      error.payload = payload;
      error.request = { method, path: requestPath, status: response.status };
      throw error;
    }
    return { statusCode: response.status, payload };
  }

  async list(apiPath, query = {}, options = {}) {
    const items = [];
    let nextPath = apiPath;
    let nextQuery = query;
    const paginate = options.paginate !== false;

    while (nextPath) {
      const { payload } = await this.request("GET", nextPath, { query: nextQuery });
      if (Array.isArray(payload)) return nextPath === apiPath ? payload : items.concat(payload);
      if (!Array.isArray(payload.results)) return items;

      items.push(...payload.results);
      if (!paginate) return items;
      nextPath = payload.next || "";
      nextQuery = {};
    }

    return items;
  }
}

function setPaaShupFetchForTests(fetchImpl) {
  paashupFetch = fetchImpl || fetch;
}

async function dockerHosts(client, tag = "") {
  const hosts = await client.list("/api/plugins/docker/hosts/", { limit: 1000 });
  return hosts.filter((host) => hostMatchesTag(host, tag));
}

async function hostIdQuery(client, tag = "") {
  if (!tag) return {};
  const hosts = await dockerHosts(client, tag);
  return hosts.length ? { host_id: hosts.map((host) => host.id) } : { host_id: "__none__" };
}

module.exports = {
  PaaShupClient,
  dockerHosts,
  hostIdQuery,
  paashupAuthHeader,
  setPaaShupFetchForTests,
};
