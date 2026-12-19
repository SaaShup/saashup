const { templateNames, validTemplateNames } = require('../lib/template-names');
const { parseProfiles: parseStoredProfiles } = require('../lib/state');
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

function plainObject(value) {
  return value && typeof value === "object" && !Array.isArray(value)
    ? JSON.parse(JSON.stringify(value))
    : {};
}

function normalizeImportedProfiles(profiles, maxInstancesValue, plainObject) {
  return Object.fromEntries(Object.entries(plainObject(profiles)).map(([name, profile]) => {
    const normalized = plainObject(profile);
    if (normalized.enrollment_limit === undefined) {
      const legacyLimit = normalized.max_templates ?? normalized.max_instances;
      if (legacyLimit !== undefined) normalized.enrollment_limit = maxInstancesValue(legacyLimit);
    }
    delete normalized.max_templates;
    return [name, normalized];
  }));
}

function cleanStoredConfig(config, parseProfiles, profilesWithSingleDefault, plainObject) {
  const data = plainObject(config);
  const profiles = profilesWithSingleDefault(parseProfiles(data.profiles));
  const profile = data.profile || data.config_profile || Object.keys(profiles).sort((a, b) => a.localeCompare(b))[0] || "";
  return {
    customer_name: data.customer_name || "",
    profile,
    config_profile: profile,
    profiles,
  };
}

function redactProfileTokens(config) {
  const result = JSON.parse(JSON.stringify(config));
  const redact = (profile) => {
    if (!profile || typeof profile !== "object") return;
    if (profile.token) {
      const token = String(profile.token);
      profile.token_hint = token.length > 4 ? token.slice(-4) : "";
      profile.token_configured = true;
    }
    delete profile.token;
  };
  redact(result);
  for (const profile of Object.values(result.profiles || {})) redact(profile);
  return result;
}

function normalizedPaashupUrl(value) {
  return String(value || '').trim().replace(/\/+$/, '').toLowerCase();
}

function expandedConfigForResponse(config, selectedProfileConfig, parseProfiles, profilesWithSingleDefault, plainObject) {
  const stored = cleanStoredConfig(config, parseProfiles, profilesWithSingleDefault, plainObject);
  const selected = stored.profile ? selectedProfileConfig({ profile: stored.profile, config_profile: stored.profile }) : {};
  const profiles = { ...stored.profiles };
  if (stored.profile) {
    const selectedProfile = { ...plainObject(selected) };
    delete selectedProfile.customer_name;
    delete selectedProfile.profile;
    delete selectedProfile.config_profile;
    delete selectedProfile.profiles;
    profiles[stored.profile] = { ...plainObject(profiles[stored.profile]), ...selectedProfile };
  }
  return {
    customer_name: stored.customer_name,
    profile: stored.profile,
    config_profile: stored.config_profile,
    profiles,
  };
}

const brandingFields = ["brand_logo", "brand_primary", "brand_secondary", "brand_background", "brand_welcome", "brand_url", "brand_footer"];

function hexColorValue(value) {
  const hex = String(value || "").trim().toLowerCase();
  return /^#[0-9a-f]{6}$/.test(hex) ? hex : "";
}

function httpUrlValue(value) {
  const url = String(value || "").trim().slice(0, 300);
  return /^https?:\/\/\S+$/i.test(url) ? url : "";
}

function brandingForStore(input, plainObject) {
  const data = plainObject(input);
  const text = (value, max) => String(value || "").trim().slice(0, max);
  const branding = {
    brand_primary: hexColorValue(data.brand_primary),
    brand_secondary: hexColorValue(data.brand_secondary),
    brand_welcome: text(data.brand_welcome, 500),
    brand_url: httpUrlValue(data.brand_url),
    brand_footer: text(data.brand_footer, 120),
  };
  return Object.fromEntries(Object.entries(branding).filter(([, value]) => value));
}

const BRANDING_IMAGE_MAX_BYTES = 1024 * 1024;

function decodedBrandingImage(value) {
  const base64 = String(value || "").replace(/^data:[^;]+;base64,/, "").trim();
  if (!base64) return { buffer: null };
  if (base64.length > Math.ceil((BRANDING_IMAGE_MAX_BYTES * 4) / 3) + 16) {
    return { error: "image exceeds the 1MB limit" };
  }
  const buffer = Buffer.from(base64, "base64");
  if (!buffer.length) return { error: "invalid image encoding" };
  if (buffer.length > BRANDING_IMAGE_MAX_BYTES) return { error: "image exceeds the 1MB limit" };
  const isWebp = buffer.length > 12
    && buffer.toString("ascii", 0, 4) === "RIFF"
    && buffer.toString("ascii", 8, 12) === "WEBP";
  if (!isWebp) return { error: "image must be WebP encoded" };
  return { buffer };
}

function publicConfigForResponse(config, selectedProfileConfig, parseProfiles, profilesWithSingleDefault, plainObject, { includeHidden = false, brandings = {} } = {}) {
  const expanded = expandedConfigForResponse(config, selectedProfileConfig, parseProfiles, profilesWithSingleDefault, plainObject);
  const publicProfileFields = [
    "domain",
    "tag",
    "enrollment_limit",
    "enrollment_instance_limit",
    "cpu_limit",
    "memory_limit",
    "max_instances",
    "owner_env_var",
    "cloudflare_filter",
    "saashup_visible",
    "payment_required",
  ];
  const credentialFields = {
    netbox: "netbox_configured",
    token: "token_configured",
    proxy: "proxy_configured",
    smtp_config: "smtp_configured",
  };
  const publicProfile = (profile) => {
    const data = plainObject(profile);
    const branding = plainObject(plainObject(brandings)[String(data.branding || "").trim()]);
    const brandingSource = Object.keys(branding).length ? branding : data;
    return {
      ...Object.fromEntries(publicProfileFields
        .filter((key) => data[key] !== undefined)
        .map((key) => [key, data[key]])),
      ...Object.fromEntries(brandingFields
        .filter((key) => brandingSource[key] !== undefined && brandingSource[key] !== "")
        .map((key) => [key, brandingSource[key]])),
      ...Object.fromEntries(Object.entries(credentialFields)
        .map(([key, flag]) => [flag, Boolean(data[key] || data[flag])])),
    };
  };
  const profiles = Object.fromEntries(Object.entries(plainObject(expanded.profiles))
    .filter(([, profile]) => includeHidden || plainObject(profile).saashup_visible === true || plainObject(profile).saashup_default === true)
    .map(([name, profile]) => [name, publicProfile(profile)]));

  const selectedProfile = plainObject(expanded.profiles[expanded.profile]);
  const expandedVisible = selectedProfile.saashup_visible === true || selectedProfile.saashup_default === true;
  const showSelectedProfile = includeHidden || expandedVisible;
  let selectedProfileName = "";
  let selectedConfigProfileName = "";
  if (showSelectedProfile) {
    selectedProfileName = expanded.profile;
    selectedConfigProfileName = expanded.config_profile;
  }

  return {
    customer_name: expanded.customer_name || "",
    payment_available: Object.values(plainObject(expanded.profiles)).some((profile) => plainObject(profile).payment_required === true),
    profile: selectedProfileName,
    config_profile: selectedConfigProfileName,
    profiles,
  };
}


function workflowsForVisibleTemplates(workflows, templates) {
  const visible = new Set(Object.keys(plainObject(templates)).map((name) => name.toLowerCase()));
  return Object.fromEntries(Object.entries(plainObject(workflows))
    .map(([name, workflow]) => {
      const entry = plainObject(workflow);
      if (!Array.isArray(entry.steps)) return [name, entry];
      return [name, {
        ...entry,
        steps: entry.steps.filter((step) => {
          const template = String(plainObject(step).template || "").trim().toLowerCase();
          return !template || visible.has(template);
        }),
      }];
    })
    .filter(([, workflow]) => !Array.isArray(workflow.steps) || workflow.steps.length));
}

function enrollmentTemplateUsage(state, profile, templateName) {
  return 0;
}

function templateEntryByName(templates, name) {
  const requested = String(name || "").trim();
  const objectValue = (value) => value && typeof value === "object" && !Array.isArray(value) ? value : {};
  const templateMap = objectValue(templates);
  const direct = templateMap[requested];
  if (direct) return { name: requested, template: objectValue(direct) };
  const match = Object.keys(templateMap).find((templateName) => templateName.toLowerCase() === requested.toLowerCase());
  return match ? { name: match, template: objectValue(templateMap[match]) } : null;
}

function workflowsWithoutTemplate(workflows, templateName, plainObject) {
  const deleted = String(templateName || "").trim().toLowerCase();
  if (!deleted) return plainObject(workflows);
  return Object.fromEntries(Object.entries(plainObject(workflows))
    .map(([name, workflow]) => {
      const entry = plainObject(workflow);
      if (!Array.isArray(entry.steps)) return [name, entry];
      const steps = entry.steps.filter((step) => (
        String((typeof step === "string" ? step : plainObject(step).template) || "").trim().toLowerCase() !== deleted
      ));
      return [name, { ...entry, steps }];
    })
    .filter(([, workflow]) => !Array.isArray(workflow.steps) || workflow.steps.length));
}

// The UI saves templates merged across visible profiles; each profile's config context must only hold its own entries.
function catalogEntriesByProfile(entries, defaultProfile, plainObject) {
  const groups = {};
  Object.entries(plainObject(entries)).forEach(([name, entry]) => {
    const value = plainObject(entry);
    const profile = String(value.config_profile || value.profile || defaultProfile || "");
    groups[profile] = { ...groups[profile], [name]: entry };
  });
  return groups;
}

// A template name (case-insensitive) may only belong to one profile.
function templateNameConflict(templatesByProfile, existingByProfile) {
  const owners = new Map();
  Object.entries(existingByProfile).forEach(([profile, entries]) => {
    Object.keys(entries).forEach((name) => owners.set(name.toLowerCase(), profile));
  });
  const claimed = new Map();
  for (const [profile, entries] of Object.entries(templatesByProfile)) {
    for (const name of Object.keys(entries)) {
      const key = name.toLowerCase();
      const owner = claimed.get(key) ?? owners.get(key);
      if (owner !== undefined && owner !== profile) return { name, profile: owner };
      claimed.set(key, profile);
    }
  }
  return null;
}

function unquoteDockerfileEnvValue(value) {
  const text = String(value);
  if ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'"))) {
    return text.slice(1, -1);
  }
  return text;
}

function dockerfileEnvEntries(dockerfileText = "") {
  const instructions = [];
  let current = "";

  String(dockerfileText).split(/\r?\n/).forEach((line) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) return;

    current = current ? `${current} ${trimmed}` : trimmed;
    if (trimmed.endsWith("\\")) {
      current = current.slice(0, -1).trim();
      return;
    }

    instructions.push(current);
    current = "";
  });

  if (current) instructions.push(current);

  const seen = new Set();
  const entries = [];
  instructions
    .filter((instruction) => /^ENV\s+/i.test(instruction))
    .forEach((instruction) => {
      const body = instruction.replace(/^ENV\s+/i, "");
      const matches = body.matchAll(/([A-Za-z_][A-Za-z0-9_]*)=("[^"]*"|'[^']*'|\S*)/g);
      for (const match of matches) {
        const name = match[1];
        if (seen.has(name)) continue;
        seen.add(name);
        entries.push({ name, defaultValue: unquoteDockerfileEnvValue(match[2]) });
      }
    });

  return entries;
}

function environmentVariablesForResponse(env = process.env, dockerfileText = "") {
  const assistantSecrets = new Set(["OPENAI_API_KEY", "ANTHROPIC_API_KEY"]);
  return dockerfileEnvEntries(dockerfileText)
    .filter(({ name }) => !name.startsWith("ASSISTANT_") && !name.startsWith("FORGEJO_") && !name.startsWith("OIDC_") && !name.startsWith("SAASHUP_OIDC_") && name !== "SESSION_SECRET" && name !== "SAASHUP_SESSION_SECRET" && !assistantSecrets.has(name))
    .map(({ name, defaultValue }) => ({ name, value: String(env?.[name] ?? defaultValue ?? "") }));
}

function includeTemplateWorkflows(query = {}) {
  return query.include_workflows === "true";
}

function templateNameRequired(name) {
  return !String(name || "").trim();
}

async function templatesOnlyResponse({ templates }) {
  return templates;
}

async function templatesWithWorkflowsResponse({
  req,
  requestedProfile,
  profile,
  ownerOnly,
  templates,
  workflowsForRequest,
  workflowsForVisibleProfiles,
  visibleProfileNames,
  profileNames,
  includeHidden,
}) {
  const workflows = requestedProfile
    ? await workflowsForRequest(req, profile)
    : await workflowsForVisibleProfiles(req, { includeHidden });
  return {
    templates,
    workflows: ownerOnly ? workflowsForVisibleTemplates(workflows, templates) : workflows,
    profiles: requestedProfile ? [requestedProfile] : (profileNames || visibleProfileNames()),
  };
}

async function templatesResponseForRequest(req, {
  readState,
  templatesForRequest,
  templatesForVisibleProfiles,
  workflowsForRequest,
  workflowsForVisibleProfiles,
  visibleProfileNames,
  allowWorkflows = true,
  includeHidden = false,
}) {
  const state = readState();
  const requestedProfile = req.query.profile || req.query.config_profile || "";
  const profile = requestedProfile || state.config?.profile || state.config?.config_profile || "";
  const ownerOnly = req.query.owner_only === "true" || req.query.enroll === "true";
  includeHidden = includeHidden && !ownerOnly;
  const templates = requestedProfile
    ? await templatesForRequest(req, requestedProfile, { ownerOnly })
    : await templatesForVisibleProfiles(req, { ownerOnly, includeHidden });

  const responseBuilder = {
    false: templatesOnlyResponse,
    true: templatesWithWorkflowsResponse,
  }[String(allowWorkflows && includeTemplateWorkflows(req.query))];
  return responseBuilder({
    req,
    requestedProfile,
    profile,
    ownerOnly,
    templates,
    workflowsForRequest,
    workflowsForVisibleProfiles,
    visibleProfileNames,
    profileNames: includeHidden ? Object.keys(parseStoredProfiles(state.config?.profiles)).sort() : undefined,
    includeHidden,
  });
}

function registerConfigRoutes(app, {
  stripeConfigured = () => false,
  authorization,
  oidcAuth,
  appOwnerEmail,
  authUserFromRequest,
  brandingLimit = 1,
  brandingStore,
  maxInstancesValue,
  parseProfiles,
  plainObject,
  processEnv = process.env,
  readDockerfile = (dockerfilePath) => fs.readFileSync(dockerfilePath, "utf8"),
  dockerfilePath = path.join(process.cwd(), "Dockerfile"),
  dataPath = path.join(process.cwd(), "data"),
  profilesWithSingleDefault,
  publicApiGuard,
  publisherSecret = '',
  publisherUrl = 'http://127.0.0.1:18888',
  publisherImagePrefix = '127.0.0.1:3003/integration-publisher',
  getPublisher = () => ({ publisherSecret, publisherUrl, publisherImagePrefix }),
  publisherFetch = fetch,
  readState,
  registrySecretForTemplate,
  requireAdmin,
  selectedProfileConfig,
  sharedStorage,
  sendContactEmail,
  sendTestEmail,
  syncTemplatesToPaaShupConfigContext,
  enrollmentTemplateDeleteUsage,
  templatesForRequest,
  templatesForVisibleProfiles = templatesForRequest,
  templatesWithCreatorEmails,
  visibleProfileNames = () => [],
  verifyContactTurnstile,
  writeState,
  workflowsForRequest,
  workflowsForVisibleProfiles = workflowsForRequest,
}) {
  app.get("/admin/config", requireAdmin, (req, res) => {
    const config = readState().config || {};
    if (!Object.keys(plainObject(config)).length) {
      res.json({});
      return;
    }
    res.json(redactProfileTokens(expandedConfigForResponse(config, selectedProfileConfig, parseProfiles, profilesWithSingleDefault, plainObject)));
  });
  app.get("/admin/environment", requireAdmin, (req, res) => {
    let dockerfileText = "";
    try {
      dockerfileText = readDockerfile(dockerfilePath);
    } catch {
      dockerfileText = "";
    }
    res.json({ variables: environmentVariablesForResponse(processEnv, dockerfileText) });
  });
  if (brandingStore) {
    const readBranding = async () => {
      const config = selectedProfileConfig({});
      if (!config.netbox || !config.token) return { brandings: {}, assets: {}, error_page_branding: '' };
      return brandingStore.read();
    };
    app.get("/config", async (req, res) => {
      const state = readState();
      if (!Object.keys(plainObject(state.config)).length) return res.json({});
      const data = await readBranding();
      res.json(publicConfigForResponse(state.config, selectedProfileConfig, parseProfiles, profilesWithSingleDefault, plainObject, { brandings: data.brandings }));
    });
    app.get("/admin/brandings", requireAdmin, async (req, res) => {
      const data = await readBranding();
      res.json({ brandings: data.brandings, limit: brandingLimit, error_page_branding: data.error_page_branding });
    });
    app.post("/admin/error-page-branding", requireAdmin, async (req, res) => {
      const name = String(plainObject(req.body).name || "").trim();
      await brandingStore.update(state => {
        if (name && !Object.hasOwn(state.brandings, name)) throw Object.assign(new Error('Unknown branding'), { status: 400 });
        state.error_page_branding = name;
      });
      res.json({ error_page_branding: name });
    });
    app.post("/admin/brandings", requireAdmin, async (req, res) => {
      const input = plainObject(req.body);
      const name = String(input.name || '').trim().slice(0, 80);
      if (!name) return res.status(400).json({ error: 'Branding name is required' });
      let branding;
      await brandingStore.update(state => {
        const existing = plainObject(state.brandings[name]);
        if (!Object.hasOwn(state.brandings, name) && Object.keys(state.brandings).length >= brandingLimit) throw Object.assign(new Error(`Branding limit reached (${brandingLimit} max).`), { status: 409 });
        const id = /^[a-f0-9]{12}$/.test(String(existing.id || '')) ? existing.id : crypto.randomBytes(6).toString('hex');
        branding = { id, ...brandingForStore(input, plainObject) };
        for (const kind of [{ suffix: 'logo', upload: 'logo_upload', remove: 'logo_remove', field: 'brand_logo' }, { suffix: 'bg', upload: 'background_upload', remove: 'background_remove', field: 'brand_background' }]) {
          const file = `${id}-${kind.suffix}.webp`;
          if (input[kind.upload]) {
            const { buffer, error } = decodedBrandingImage(input[kind.upload]);
            if (error || !buffer) throw Object.assign(new Error(`${kind.field}: ${error || 'invalid image'}`), { status: 400 });
            state.assets[file] = buffer.toString('base64');
            branding[kind.field] = `/branding-assets/${file}?v=${Date.now()}`;
          } else if (input[kind.remove] === true) delete state.assets[file];
          else if (existing[kind.field]) branding[kind.field] = existing[kind.field];
        }
        state.brandings[name] = branding;
      });
      res.json({ name, branding });
    });
    app.get("/branding-assets/:file", async (req, res) => {
      const file = String(req.params.file || '');
      if (!/^[a-f0-9]{12}-(logo|bg)\.webp$/.test(file)) return res.status(404).end();
      const data = await readBranding();
      const image = data.assets[file];
      if (!image) return res.status(404).end();
      res.set('X-Content-Type-Options', 'nosniff');
      res.set('Cache-Control', 'public, max-age=86400');
      res.type('image/webp').send(Buffer.from(image, 'base64'));
    });
    app.delete("/admin/brandings/:name", requireAdmin, async (req, res) => {
      const name = String(req.params.name || '').trim();
      if (!name) return res.status(400).json({ error: 'Branding name is required' });
      await brandingStore.update(state => {
        const id = String(state.brandings[name]?.id || '');
        if (/^[a-f0-9]{12}$/.test(id)) { delete state.assets[`${id}-logo.webp`]; delete state.assets[`${id}-bg.webp`]; }
        delete state.brandings[name];
        if (state.error_page_branding === name) state.error_page_branding = '';
      });
      writeState(state => {
        const config = plainObject(state.config);
        const profiles = parseProfiles(config.profiles);
        Object.entries(profiles).forEach(([key, profile]) => { if (profile.branding === name) { delete profile.branding; profiles[key] = profile; } });
        state.config = { ...config, profiles };
        return state;
      });
      res.json({ deleted: name });
    });
    app.use((error, req, res, next) => {
      if (!req.path.startsWith('/admin/brandings') && req.path !== '/admin/error-page-branding' && req.path !== '/config' && !req.path.startsWith('/branding-assets/')) return next(error);
      res.status(error.status || 502).json({ error: error.status ? error.message : 'Branding storage is unavailable.' });
    });
  } else {
  app.get("/config", (req, res) => {
    const state = readState();
    const config = state.config || {};
    if (!Object.keys(plainObject(config)).length) {
      res.json({});
      return;
    }
    res.json(publicConfigForResponse(config, selectedProfileConfig, parseProfiles, profilesWithSingleDefault, plainObject, {
      brandings: plainObject(state.brandings),
    }));
  });
  app.get("/admin/brandings", requireAdmin, (req, res) => {
    const state = readState();
    res.json({
      brandings: plainObject(state.brandings),
      limit: brandingLimit,
      error_page_branding: String(state.error_page_branding || ""),
    });
  });
  app.post("/admin/error-page-branding", requireAdmin, (req, res) => {
    const name = String(plainObject(req.body).name || "").trim();
    if (name && !Object.hasOwn(plainObject(readState().brandings), name)) {
      res.status(400).json({ error: "Unknown branding" });
      return;
    }
    writeState((state) => {
      state.error_page_branding = name;
      return state;
    });
    res.json({ error_page_branding: name });
  });
  app.post("/admin/brandings", requireAdmin, (req, res) => {
    const body = plainObject(req.body);
    const name = String(body.name || "").trim().slice(0, 80);
    if (!name) {
      res.status(400).json({ error: "Branding name is required" });
      return;
    }
    const storedBrandings = plainObject(readState().brandings);
    if (!Object.hasOwn(storedBrandings, name) && Object.keys(storedBrandings).length >= brandingLimit) {
      const brandingNoun = brandingLimit === 1 ? "branding" : "brandings";
      res.status(409).json({ error: `Branding limit reached (${brandingLimit} ${brandingNoun} max). Delete an existing branding or raise the BRANDING_LIMIT environment variable.` });
      return;
    }
    const existing = plainObject(storedBrandings[name]);
    const id = /^[a-f0-9]{12}$/.test(String(existing.id || "")) ? existing.id : crypto.randomBytes(6).toString("hex");
    const branding = { id, ...brandingForStore(body, plainObject) };
    const brandingDir = path.join(dataPath, "branding");
    const imageKinds = [
      { suffix: "logo", uploadKey: "logo_upload", removeKey: "logo_remove", field: "brand_logo" },
      { suffix: "bg", uploadKey: "background_upload", removeKey: "background_remove", field: "brand_background" },
    ];

    for (const kind of imageKinds) {
      const filePath = path.join(brandingDir, `${id}-${kind.suffix}.webp`);
      if (body[kind.uploadKey]) {
        const { buffer, error } = decodedBrandingImage(body[kind.uploadKey]);
        if (error || !buffer) {
          res.status(400).json({ error: `${kind.field}: ${error || "invalid image"}` });
          return;
        }
        fs.mkdirSync(brandingDir, { recursive: true });
        fs.writeFileSync(filePath, buffer);
        branding[kind.field] = `/branding-assets/${id}-${kind.suffix}.webp?v=${Date.now()}`;
      } else if (body[kind.removeKey] === true) {
        try { fs.unlinkSync(filePath); } catch { /* already absent */ }
      } else if (existing[kind.field]) {
        branding[kind.field] = existing[kind.field];
      }
    }

    writeState((state) => {
      state.brandings = { ...plainObject(state.brandings), [name]: branding };
      return state;
    });
    res.json({ name, branding });
  });
  app.get("/branding-assets/:file", (req, res) => {
    const file = String(req.params.file || "");
    if (!/^[a-f0-9]{12}-(logo|bg)\.webp$/.test(file)) {
      res.status(404).end();
      return;
    }
    res.set("X-Content-Type-Options", "nosniff");
    res.set("Cache-Control", "public, max-age=86400");
    res.sendFile(path.join(dataPath, "branding", file), (error) => {
      if (error) res.status(404).end();
    });
  });
  app.delete("/admin/brandings/:name", requireAdmin, (req, res) => {
    const name = String(req.params.name || "").trim();
    if (!name) {
      res.status(400).json({ error: "Branding name is required" });
      return;
    }
    const existing = plainObject(plainObject(readState().brandings)[name]);
    const existingId = String(existing.id || "");
    if (/^[a-f0-9]{12}$/.test(existingId)) {
      ["logo", "bg"].forEach((suffix) => {
        try { fs.unlinkSync(path.join(dataPath, "branding", `${existingId}-${suffix}.webp`)); } catch { /* already absent */ }
      });
    }
    writeState((state) => {
      const brandings = { ...plainObject(state.brandings) };
      delete brandings[name];
      state.brandings = brandings;
      const config = plainObject(state.config);
      const profiles = parseProfiles(config.profiles);
      Object.entries(profiles).forEach(([profileName, profile]) => {
        const data = plainObject(profile);
        if (String(data.branding || "").trim() === name) {
          delete data.branding;
          profiles[profileName] = data;
        }
      });
      state.config = { ...config, profiles };
      if (String(state.error_page_branding || "").trim() === name) state.error_page_branding = "";
      return state;
    });
    res.json({ deleted: name });
  });
  }
  app.get("/mail-settings", requireAdmin, (req, res) => res.json({ owner_email_configured: Boolean(appOwnerEmail) }));
  app.get("/registry-webhook-secret", authorization.requireProtectedAdmin, (req, res) => {
    const template = req.query.template || "";
    const image = req.query.image || "";
    res.json({ secret: template ? registrySecretForTemplate(template, image) : "" });
  });
  app.post("/test-email", requireAdmin, async (req, res) => {
    try {
      const data = { ...selectedProfileConfig(req.body), ...req.body };
      const info = await sendTestEmail(data);
      res.json({
        status: "sent",
        message_id: info?.messageId || "",
        accepted: Array.isArray(info?.accepted) ? info.accepted : [],
        rejected: Array.isArray(info?.rejected) ? info.rejected : [],
        response: info?.response || "",
      });
    } catch (error) {
      const status = Number.isFinite(Number(error.statusCode)) ? Number(error.statusCode) : 500;
      res.status(status).json({ detail: error.message || "email test failed" });
    }
  });
  app.options("/contact", publicApiGuard);
  app.post("/contact", publicApiGuard, async (req, res) => {
    try {
      const data = { ...req.query, ...req.body };
      await verifyContactTurnstile(data, req);
      const info = await sendContactEmail(data);
      res.json({
        status: "sent",
        skipped: Boolean(info?.skipped),
        message_id: info?.messageId || "",
        accepted: Array.isArray(info?.accepted) ? info.accepted : [],
        rejected: Array.isArray(info?.rejected) ? info.rejected : [],
        response: info?.response || "",
      });
    } catch (error) {
      res.status(error.statusCode || 502).json({ detail: error.message || "contact email failed" });
    }
  });
  app.delete("/config", requireAdmin, (req, res) => {
    writeState((state) => {
      state.config = {};
      return state;
    });
    res.json({});
  });
  const saveProfileConfig = async (req, res) => {
    const input = req.method === "POST" ? (req.body || {}) : req.query;
    const profileName = input.profile || input.config_profile || "";
    const configProfileName = input.config_profile || input.profile || "";
    const existingConfig = plainObject(readState().config);
    const storedProfiles = parseProfiles(existingConfig.profiles);
    const parsedProfiles = profilesWithSingleDefault(normalizeImportedProfiles(parseProfiles(input.profiles), maxInstancesValue, plainObject));
    if (Object.entries(parsedProfiles).some(([name, profile]) => profile.payment_required === true && storedProfiles[name]?.payment_required !== true)) {
      let configured = false;
      try { configured = stripeConfigured(); } catch { /* Fail closed if settings cannot be read. */ }
      if (!configured) return res.status(409).json({ detail: "Configure a Stripe account before enabling payment." });
    }
    for (const [name, profile] of Object.entries(parsedProfiles)) {
      const previous = plainObject(storedProfiles[name]);
      if (!profile.token && previous.token) profile.token = previous.token;
      delete profile.token_hint;
      delete profile.token_configured;
    }
    const selectedInputProfile = plainObject(parsedProfiles[profileName]);
    const existingProfile = plainObject(storedProfiles[profileName]);
    if (profileName) {
      const isExisting = Object.prototype.hasOwnProperty.call(storedProfiles, profileName);
      const instanceLimit = selectedInputProfile.enrollment_instance_limit === undefined
        ? (existingProfile.enrollment_instance_limit ?? (isExisting ? null : 5))
        : selectedInputProfile.enrollment_instance_limit;
      if (instanceLimit === null || instanceLimit === '') selectedInputProfile.enrollment_instance_limit = null;
      else if (!Number.isSafeInteger(Number(instanceLimit)) || Number(instanceLimit) < 0) return res.status(400).json({ detail: 'Invalid instance limit per enrollment.' });
      else selectedInputProfile.enrollment_instance_limit = Number(instanceLimit);
      for (const [key, choices, defaultValue] of [
        ['cpu_limit', [0, 0.25, 0.5, 1, 1.5, 2, 4], 0.25],
        ['memory_limit', [0, 134217728, 268435456, 536870912, 1073741824, 2147483648, 4294967296], 268435456],
      ]) {
        const value = Number(selectedInputProfile[key] ?? existingProfile[key] ?? (isExisting ? 0 : defaultValue));
        if (!choices.includes(value)) return res.status(400).json({ detail: `Invalid ${key} preset.` });
        selectedInputProfile[key] = value;
      }
    }
    const secretValue = (key) => {
      const values = [input[key], selectedInputProfile[key], existingProfile[key], existingConfig[key]];
      return values.find((value) => String(value || "").trim()) || "";
    };
    const selectedProfileLimit = selectedInputProfile.enrollment_limit
      ?? selectedInputProfile.max_templates
      ?? selectedInputProfile.max_instances;
    const enrollmentLimit = maxInstancesValue(selectedProfileLimit ?? input.enrollment_limit ?? input.max_templates ?? input.max_instances);
    const ownerEnvVar = String(input.owner_env_var ?? selectedInputProfile.owner_env_var ?? "SAASHUP_OWNER").trim() || "SAASHUP_OWNER";
    const cloudflareFilter = input.cloudflare_filter !== undefined
      ? input.cloudflare_filter !== "false"
      : selectedInputProfile.cloudflare_filter !== false;
    if (profileName) {
      parsedProfiles[profileName] = {
        ...selectedInputProfile,
        netbox: secretValue("netbox"),
        token: secretValue("token"),
        proxy: secretValue("proxy"),
        domain: input.domain ?? selectedInputProfile.domain ?? "",
        tag: input.tag ?? selectedInputProfile.tag ?? "",
        enrollment_limit: enrollmentLimit,
        owner_env_var: ownerEnvVar,
        cloudflare_filter: cloudflareFilter,
        smtp_config: secretValue("smtp_config"),
        ...(selectedInputProfile.saashup_visible === true || selectedInputProfile.saashup_default === true ? { saashup_visible: true } : {}),
      };
    }
    const profiles = profilesWithSingleDefault(parsedProfiles);
    if (sharedStorage?.isInitializing()) return res.status(503).json({ detail: 'Shared storage discovery is still in progress; retry saving the profile.' });
    if (sharedStorage?.pendingError() && !sharedStorage.readScope()) {
      if (Object.entries(storedProfiles).some(([name, profile]) => profile.netbox && (!profiles[name] || normalizedPaashupUrl(profiles[name].netbox) !== normalizedPaashupUrl(profile.netbox)))) {
        return res.status(409).json({ detail: 'Shared storage discovery has not succeeded; preserve the existing PaaShup profiles until it can be retried.' });
      }
    }
    const storageScope = sharedStorage?.readScope();
    if (storageScope?.profile) {
      const storageProfile = profiles[storageScope.profile];
      if (!storageProfile || normalizedPaashupUrl(storageProfile.netbox) !== normalizedPaashupUrl(storageScope.netbox)) {
        return res.status(409).json({ detail: 'The shared storage profile and its PaaShup address must be preserved.' });
      }
    }
    const selectedProfile = plainObject(profiles[profileName]);
    const profileValue = (key, fallback = "") => (profileName && selectedProfile[key] !== undefined ? selectedProfile[key] : fallback);
    const config = {
      customer_name: input.customer_name || "",
      netbox: profileValue("netbox", input.netbox || ""),
      token: profileValue("token", input.token || ""),
      proxy: profileValue("proxy", input.proxy || ""),
      domain: profileValue("domain", input.domain || ""),
      tag: profileValue("tag", input.tag || ""),
      enrollment_limit: maxInstancesValue(profileValue("enrollment_limit", enrollmentLimit)),
      owner_env_var: String(profileValue("owner_env_var", ownerEnvVar)).trim(),
      cloudflare_filter: profileValue("cloudflare_filter", cloudflareFilter) !== false,
      smtp_config: profileValue("smtp_config", input.smtp_config || ""),
      profile: profileName,
      config_profile: configProfileName,
      profiles,
    };
    const storedConfig = cleanStoredConfig(config, parseProfiles, profilesWithSingleDefault, plainObject);
    writeState((state) => {
      state.config = storedConfig;
      return state;
    });
    // Pin the first usable storage profile before a later profile save can
    // change the selected deployment profile.
    let sharedStorageError;
    try { await sharedStorage?.initialize(); sharedStorage?.resolve(); }
    catch (error) { sharedStorageError = error.message; }

    let templateCatalogSync = null;
    try {
      templateCatalogSync = profileName
        ? await syncTemplatesToPaaShupConfigContext(req, profileName, {}, {}, { preserveExisting: true })
        : null;
    } catch (error) {
      templateCatalogSync = {
        action: "failed",
        detail: error.message || "template catalog sync failed",
      };
    }

    res.json(redactProfileTokens({ ...config, ...(templateCatalogSync ? { template_catalog_sync: templateCatalogSync } : {}), ...(sharedStorageError ? { shared_storage_error: sharedStorageError } : {}) }));
  };
  app.get("/webhook", requireAdmin, saveProfileConfig);
  app.post("/webhook", requireAdmin, saveProfileConfig);

  app.get("/templates", authorization.requireProtectedLogin, async (req, res) => {
    const admin = authorization.isProtectedAdmin(req);
    const result = await templatesResponseForRequest(req, {
      readState,
      templatesForRequest,
      templatesForVisibleProfiles,
      workflowsForRequest,
      workflowsForVisibleProfiles,
      visibleProfileNames,
      allowWorkflows: admin,
      includeHidden: admin,
    });
    if (admin) return res.json(result);
    // Profile identifiers let the order page select the right catalog without
    // exposing image settings, environment variables, or other template data.
    const names = Object.fromEntries(Object.entries(result).map(([name, template]) => {
      const profile = template?.config_profile || template?.profile || req.query.profile || req.query.config_profile;
      const paymentRequired = selectedProfileConfig({ profile, config_profile: profile }).payment_required === true;
      const price = template?.monthly_price_cents;
      return [name, { ...templateNames(template), ...([false, "false", "0", "off", "no", "disabled"].includes(template?.saashup_enabled) ? { saashup_enabled: false } : {}), ...(typeof profile === 'string' && profile.trim() ? { config_profile: profile.trim() } : {}), payment_required: paymentRequired, ...(paymentRequired && Number.isSafeInteger(price) && price >= 0 ? { monthly_price_cents: price } : {}) }];
    }));
    return res.json(includeTemplateWorkflows(req.query) ? { templates: names, workflows: {}, profiles: [] } : names);
  });
  app.post("/templates", requireAdmin, async (req, res) => {
    const creatorEmail = authUserFromRequest(req).email || "";
    const state = readState();
    const payload = plainObject(req.body);
    const hasCatalogShape = Object.hasOwn(payload, "templates") || Object.hasOwn(payload, "workflows");
    const profile = req.query.profile || req.query.config_profile || payload.profile || payload.config_profile || state.config?.profile || state.config?.config_profile || "";
    const workflows = plainObject(hasCatalogShape ? payload.workflows : state.workflows);
    const templates = templatesWithCreatorEmails(hasCatalogShape ? payload.templates : payload, plainObject(state.templates), creatorEmail);
    if (Object.values(templates).some((template) => template.monthly_price_cents !== undefined && (!Number.isSafeInteger(template.monthly_price_cents) || template.monthly_price_cents < 0 || template.monthly_price_cents > 100000000))) {
      return res.status(400).json({ detail: "Template monthly price must be a non-negative number of cents." });
    }
    if (Object.values(templates).some((template) => !validTemplateNames(template))) return res.status(400).json({ detail: "Invalid buyer-facing name or aliases." });
    const templatesByProfile = catalogEntriesByProfile(templates, profile, plainObject);
    const workflowsByProfile = catalogEntriesByProfile(workflows, profile, plainObject);
    const configuredProfiles = Object.keys(parseProfiles(plainObject(state.config).profiles));
    try {
      const existingTemplates = configuredProfiles.length > 1 ? await templatesForVisibleProfiles(req, { includeHidden: true }) : {};
      const conflict = templateNameConflict(templatesByProfile, catalogEntriesByProfile(existingTemplates, profile, plainObject));
      if (conflict) {
        res.status(409).json({
          code: "template_name_taken",
          detail: `Template "${conflict.name}" already exists in profile "${conflict.profile}".`,
          template: conflict.name,
          profile: conflict.profile,
        });
        return;
      }
      // Profiles that currently hold templates are synced too, so deleting a profile's last template empties its context.
      const otherProfiles = [...new Set([
        ...Object.keys(templatesByProfile),
        ...Object.keys(workflowsByProfile),
        ...Object.values(existingTemplates).map((template) => String(plainObject(template).config_profile || "")),
      ])].filter((name) => name !== String(profile) && configuredProfiles.includes(name));

      const syncResult = await syncTemplatesToPaaShupConfigContext(req, profile, templatesByProfile[profile] || {}, workflowsByProfile[profile] || {});
      for (const otherProfile of otherProfiles) {
        await syncTemplatesToPaaShupConfigContext(req, otherProfile, templatesByProfile[otherProfile] || {}, workflowsByProfile[otherProfile] || {});
      }
      if (!syncResult) {
        writeState((state) => {
          state.templates = templates;
          state.workflows = workflows;
          return state;
        });
      }
      if (req.query.include_workflows === "true" || hasCatalogShape) {
        res.json({ templates, workflows });
        return;
      }
      res.json(templates);
    } catch (error) {
      res.status(error.statusCode || 502).json({ detail: error.message || "template sync failed", payload: error.payload });
    }
  });

  app.put("/enroll/template/:name", oidcAuth.loginRequired, async (req, res) => {
    const creator = authorization.email(req);
    if (!creator) return res.status(403).json({ detail: "A verified email is required" });
    const profile = String(req.query.profile || req.query.config_profile || readState().config?.profile || readState().config?.config_profile || "");
    const changes = plainObject(req.body);
    const allowed = new Set(["image", "version", "instance", "dns_name", "network", "log_driver", "log_driver_options", "traefik", "all_hosts", "saashup_enabled", "max_instances", "images_to_keep", "env", "labels", "ports", "display_name", "aliases"]);
    if (!validTemplateNames(changes)) return res.status(400).json({ detail: "Invalid buyer-facing name or aliases." });
    if (!Object.keys(changes).length || Object.keys(changes).some((key) => !allowed.has(key))) return res.status(400).json({ detail: "Unsupported or empty template changes" });
    try {
      const templates = await templatesForRequest(req, profile);
      const entry = templateEntryByName(templates, req.params.name);
      const template = plainObject(entry?.template);
      const templateProfile = String(template.config_profile || template.profile || "");
      if (!entry || (!authorization.isAdmin(req) && String(template.creator_email || "").trim().toLowerCase() !== creator) || (templateProfile && templateProfile !== profile)) {
        return res.status(404).json({ detail: "Owned template not found" });
      }
      const updated = { ...template, ...changes, creator_email: template.creator_email, config_profile: template.config_profile || profile };
      const nextTemplates = { ...templates, [entry.name]: updated };
      const workflows = plainObject(await workflowsForRequest(req, profile));
      const nextWorkflows = Object.fromEntries(Object.entries(workflows).map(([key, workflow]) => {
        const value = plainObject(workflow);
        if (!Array.isArray(value.steps)) return [key, workflow];
        return [key, { ...value, steps: value.steps.map((step) => {
          if (typeof step === "string" || String(step?.template || "").toLowerCase() !== entry.name.toLowerCase()) return step;
          return { ...step, template_data: { ...plainObject(step.template_data), ...updated } };
        }) }];
      }));
      const result = await syncTemplatesToPaaShupConfigContext(req, profile, nextTemplates, nextWorkflows);
      if (!result) writeState((state) => {
        state.templates = { ...plainObject(state.templates), [entry.name]: updated };
        state.workflows = { ...plainObject(state.workflows), ...nextWorkflows };
        return state;
      });
      if (authorization.isProtectedAdmin?.(req)) return res.json({ name: entry.name, template: updated });
      const { registry_webhook_secret, dockerhub_webhook_secret, ...safeTemplate } = updated;
      return res.json({ name: entry.name, template: safeTemplate });
    } catch (error) {
      return res.status(error.statusCode || 502).json({ detail: error.message || "Template update failed" });
    }
  });

  app.delete("/enroll/template/:name", oidcAuth.loginRequired, async (req, res) => {
    const name = String(req.params.name || "").trim();
    const profile = req.query.profile || req.query.config_profile || readState().config?.profile || readState().config?.config_profile || "";
    const authUser = authUserFromRequest(req);
    const creator = String(authUser.email || authUser.user || "").trim().toLowerCase();
    if (!creator) return res.status(401).json({ code: "auth_required", detail: "Authentication is required." });
    if (templateNameRequired(name)) {
      res.status(400).json({ code: "template_required", detail: "Template name is required." });
      return;
    }

    const state = readState();
    const usage = enrollmentTemplateDeleteUsage
      ? await enrollmentTemplateDeleteUsage(req, profile, name, creator)
      : { blocked: enrollmentTemplateUsage(state, profile, name), owned: 0, total: enrollmentTemplateUsage(state, profile, name) };
    if (usage.total > 0) {
      const instanceNoun = Number(usage.total) === 1 ? "instance" : "instances";
      return res.status(409).json({
        code: "template_in_use",
        detail: `Template "${name}" is used by ${usage.total} ${instanceNoun}.`,
        template: name,
        instance_count: usage.total,
        blocking_instance_count: usage.blocked,
        owned_instance_count: usage.owned,
      });
    }

    const catalogTemplates = await templatesForRequest(req, profile);
    const catalogEntry = templateEntryByName(catalogTemplates, name);
    const localEntry = templateEntryByName(state.templates, name);
    const entry = catalogEntry || localEntry;
    const template = plainObject(entry?.template);
    if (!Object.keys(template).length) return res.status(404).json({ code: "template_not_found", detail: `Template "${name}" was not found.`, template: name });
    if (!authorization.isAdmin(req) && String(template.creator_email || "").trim().toLowerCase() !== creator) return res.status(403).json({ code: "template_not_owned", detail: `Template "${name}" is not owned by the current user.`, template: name });
    const templateProfile = String(template.config_profile || template.profile || "");
    if (templateProfile && templateProfile !== String(profile || "")) return res.status(404).json({ code: "template_not_found", detail: `Template "${name}" was not found for this profile.`, template: name });

    async function archiveForgeRepository() {
      const { publisherSecret, publisherUrl, publisherImagePrefix } = getPublisher();
      const imageRef = String(template.image || '');
      if (!imageRef.startsWith(`${publisherImagePrefix}/`)) return null;
      const match = imageRef.slice(publisherImagePrefix.length + 1).match(/^([a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*)(?::[^/]+)?$/);
      if (!match) return null;
      if (!publisherSecret) return { status: 'unavailable' };
      try {
        const image = `${publisherImagePrefix}/${match[1]}`;
        const configuredProfiles = Object.keys(parseProfiles(state.config?.profiles));
        for (const candidateProfile of new Set([String(profile), ...visibleProfileNames(), ...configuredProfiles])) {
          const candidates = candidateProfile === String(profile) ? catalogTemplates : await templatesForRequest(req, candidateProfile, { ownerOnly: false });
          if (Object.entries(plainObject(candidates)).some(([candidateName, candidate]) => !(candidateProfile === String(profile) && candidateName === entry.name) && [image, `${image}:`].some(prefix => prefix.endsWith(':') ? String(candidate?.image || '').startsWith(prefix) : candidate?.image === prefix))) return { status: 'in_use' };
        }
        const response = await publisherFetch(`${publisherUrl}/archive`, { method: 'POST', headers: { authorization: `Bearer ${publisherSecret}`, 'content-type': 'application/json' }, body: JSON.stringify({ name: match[1] }), signal: AbortSignal.timeout(35000) });
        if (!response.ok) return { status: 'failed' };
        const result = await response.json();
        if (!['archived', 'rename_only', 'not_found'].includes(result.status)) return { status: 'failed' };
        return { status: result.status, ...(typeof result.name === 'string' ? { name: result.name } : {}) };
      } catch { return { status: 'failed' }; }
    }

    const profileConfig = selectedProfileConfig({ profile, config_profile: profile });
    if (profileConfig.netbox && profileConfig.token) {
      const nextCatalogTemplates = { ...catalogTemplates };
      delete nextCatalogTemplates[entry.name];
      const nextCatalogWorkflows = workflowsWithoutTemplate(await workflowsForRequest(req, profile), entry.name, plainObject);
      const syncResult = await syncTemplatesToPaaShupConfigContext(req, profile, nextCatalogTemplates, nextCatalogWorkflows);
      const forgeArchive = await archiveForgeRepository();
      return res.json({ deleted: true, template: entry.name, template_catalog_sync: syncResult, ...(forgeArchive && { forge_archive: forgeArchive }) });
    }

    writeState((state) => {
      state.templates = plainObject(state.templates);
      state.workflows = workflowsWithoutTemplate(state.workflows, entry.name, plainObject);
      delete state.templates[entry.name];
      return state;
    });

    const forgeArchive = await archiveForgeRepository();
    return res.json({ deleted: true, template: entry.name, ...(forgeArchive && { forge_archive: forgeArchive }) });
  });

  app.get("/portable-config", requireAdmin, (req, res) => {
    const state = readState();
    const config = cleanStoredConfig(plainObject(state.config), parseProfiles, profilesWithSingleDefault, plainObject);
    const payload = { config: redactProfileTokens(config) };
    res.attachment(`saashup-config-${new Date().toISOString().slice(0, 10)}.json`).json(payload);
  });
  app.post("/portable-config", requireAdmin, async (req, res) => {
    const payload = plainObject(req.body);
    const config = plainObject(payload.config);
    const profiles = profilesWithSingleDefault(normalizeImportedProfiles(parseProfiles(payload.profiles || config.profiles), maxInstancesValue, plainObject));
    const currentProfiles = parseProfiles(plainObject(readState().config).profiles);
    if (sharedStorage?.isInitializing()) return res.status(503).json({ detail: 'Shared storage discovery is still in progress; retry importing the configuration.' });
    const storageScope = sharedStorage?.readScope();
    if (sharedStorage?.pendingError() && !storageScope) {
      if (Object.entries(profiles).some(([name, profile]) => currentProfiles[name]?.netbox && profile.netbox !== undefined && normalizedPaashupUrl(profile.netbox) !== normalizedPaashupUrl(currentProfiles[name].netbox))) {
        return res.status(409).json({ detail: 'Shared storage discovery has not succeeded; preserve the existing PaaShup profiles until it can be retried.' });
      }
    }
    if (storageScope?.profile && profiles[storageScope.profile]) {
      if (normalizedPaashupUrl(profiles[storageScope.profile].netbox ?? currentProfiles[storageScope.profile]?.netbox) !== normalizedPaashupUrl(storageScope.netbox)) return res.status(409).json({ detail: 'The shared storage profile and its PaaShup address must be preserved.' });
    }
    if (Object.entries(profiles).some(([name, profile]) => profile.payment_required === true && currentProfiles[name]?.payment_required !== true)) {
      let configured = false;
      try { configured = stripeConfigured(); } catch { /* Fail closed if settings cannot be read. */ }
      if (!configured) return res.status(409).json({ detail: "Configure a Stripe account before enabling payment." });
    }
    const names = Object.keys(profiles).sort((a, b) => a.localeCompare(b));
    let selectedProfile = "";
    writeState((state) => {
      const existingConfig = plainObject(state.config);
      const previousProfiles = parseProfiles(existingConfig.profiles);
      for (const [name, profile] of Object.entries(profiles)) {
        profiles[name] = Object.assign(profile, { ...plainObject(previousProfiles[name]), ...profile });
        if (!profile.token && previousProfiles[name]?.token) profile.token = previousProfiles[name].token;
        delete profile.token_hint;
        delete profile.token_configured;
      }
      const mergedProfiles = profilesWithSingleDefault({ ...previousProfiles, ...profiles });
      selectedProfile = [
        config.profile,
        config.config_profile,
        existingConfig.profile,
        existingConfig.config_profile,
        names[0],
      ].find((value) => value) || "";
      const nextConfig = {
        customer_name: config.customer_name ?? existingConfig.customer_name ?? "",
        profile: selectedProfile,
        config_profile: selectedProfile,
        profiles: mergedProfiles,
      };
      state.config = cleanStoredConfig(nextConfig, parseProfiles, profilesWithSingleDefault, plainObject);
      return state;
    });
    let sharedStorageError;
    try { await sharedStorage?.initialize(); sharedStorage?.resolve(); }
    catch (error) { sharedStorageError = error.message; }
    res.json({ status: "imported", profiles: names.length, ...(sharedStorageError ? { shared_storage_error: sharedStorageError } : {}) });
  });

  app.get("/logs", authorization.requireProtectedAdmin, (req, res) => res.type("text/plain").send(String(readState().logs || "&nbsp;<br>").replace(/\bNetBox\b/g, "PaaShup")));
  app.delete("/logs", requireAdmin, (req, res) => {
    writeState((state) => {
      state.logs = "";
      return state;
    });
    res.json({ status: "cleared" });
  });
}

module.exports = {
  registerConfigRoutes,
  normalizeImportedProfiles,
  cleanStoredConfig,
  expandedConfigForResponse,
  publicConfigForResponse,
  brandingForStore,
  decodedBrandingImage,
  workflowsForVisibleTemplates,
  enrollmentTemplateUsage,
  dockerfileEnvEntries,
  environmentVariablesForResponse,
  includeTemplateWorkflows,
  templatesResponseForRequest,
  templateEntryByName,
  templateNameRequired,
  workflowsWithoutTemplate,
};
