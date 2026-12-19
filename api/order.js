const { creationProgressFor } = require("../lib/creation-progress");

function createOrderHelpers({
  enrollmentInstanceLimit,
  authUserFromRequest,
  containerEnvValue,
  hostIdQuery,
  imagePartsFromContainer,
  isContainerStopped,
  isReadyContainer,
  labelMapFromContainer,
  logLine,
  maxInstancesValue,
  PaaShupClient,
  orderTemplateEnabled,
  ownerEnvVarName,
  plainObject,
  selectedProfileConfig,
  templateEntryForRequest,
  templateLabelValue,
  userMaxInstancesOverride = () => null,
  visibleProfileNames = () => [],
  valueText,
}) {
  function orderInstanceStatus(container) {
    if (isReadyContainer(container)) return "ready";
    if (isContainerStopped(container)) return "failed";
    return "creating";
  }

  function orderLabelValue(labels, key) {
    return templateLabelValue(labels, key) || labels[String(key).toLowerCase()] || "";
  }

  function orderInstanceFromContainer(container, labels, ownerEnvNameValue, profile) {
    const labelOwnerEnvName = orderLabelValue(labels, "owner_env_var") || ownerEnvNameValue;
    const owner = String(orderLabelValue(labels, "owner") || orderLabelValue(labels, "creator") || containerEnvValue(container, labelOwnerEnvName)).trim().toLowerCase();
    const { image, version } = imagePartsFromContainer(container, labels);
    const name = orderLabelValue(labels, "dns_name") || valueText(container.display || container.name || container.id);
    return {
      instance: name,
      dns_name: name,
      template: orderLabelValue(labels, "name") || orderLabelValue(labels, "template") || "",
      image,
      version,
      status: orderInstanceStatus(container),
      profile,
      owner,
      source: "netbox-label",
    };
  }

  async function orderInstancesForUser(req, profile, requestedTemplate = "") {
    const creator = String(authUserFromRequest(req).email || authUserFromRequest(req).user || "").trim().toLowerCase();
    if (!creator) return [];

    const config = selectedProfileConfig({ profile, config_profile: profile });
    if (!config.netbox || !config.token) return [];

    try {
      const client = new PaaShupClient(config);
      const hostFilter = await hostIdQuery(client, config.tag);
      if (hostFilter.host_id === "__none__") return [];

      const requested = String(requestedTemplate || "").trim().toLowerCase();
      const ownerEnvNameValue = ownerEnvVarName(config);
      const containers = await client.list("/api/plugins/docker/containers/", { limit: 1000, ...hostFilter });
      return containers
        .map((container) => {
          const labels = labelMapFromContainer(container);
          return orderInstanceFromContainer(container, labels, ownerEnvNameValue, profile);
        })
        .filter((item) => item.owner === creator)
        .filter((item) => item.template || !requested)
        .filter((item) => !requested || String(item.template).trim().toLowerCase() === requested)
        .map(({ owner, ...item }) => item)
        .sort((left, right) => String(left.instance).localeCompare(String(right.instance)));
    } catch (error) {
      logLine(`ORDER : PaaShup label discovery failed ${error.message || "unknown error"}`);
      return [];
    }
  }

  async function currentProfileUsage(req, profile) {
    const body = plainObject(req.body);
    const requestedTemplate = String(req.query.template || body.order_template || "").trim();
    const template = plainObject((await templateEntryForRequest(req, profile, requestedTemplate))?.template);
    const creator = String(authUserFromRequest(req).email || authUserFromRequest(req).user || "").trim().toLowerCase();
    const userOverride = creator && requestedTemplate ? await userMaxInstancesOverride(creator, requestedTemplate) : null;
    const max = userOverride !== null && userOverride !== undefined
      ? userOverride
      : maxInstancesValue(template.max_instances ?? 1);
    const visibleInstances = await orderInstancesForUser(req, profile, requestedTemplate);
    const used = visibleInstances.length;
    let shared = {};
    if (requestedTemplate && enrollmentInstanceLimit) {
      const maximum = enrollmentInstanceLimit.limit(selectedProfileConfig({ profile, config_profile: profile }));
      if (maximum !== null) {
        const total = await enrollmentInstanceLimit.count(selectedProfileConfig({ profile, config_profile: profile }), requestedTemplate);
        shared = { enrollment_max: maximum, enrollment_used: total, enrollment_remaining: Math.max(0, maximum - total), enrollment_reached: total >= maximum };
      }
    }
    return {
      profile,
      template: requestedTemplate,
      used,
      total_used: visibleInstances.length || used,
      max,
      remaining: Math.min(Math.max(0, max - used), shared.enrollment_remaining ?? Infinity),
      reached: used >= max || shared.enrollment_reached === true,
      ...shared,
      instances: visibleInstances,
    };
  }

  async function currentUsage(req, profile) {
    if (profile) return currentProfileUsage(req, profile);

    const profiles = visibleProfileNames();
    const requestedTemplate = String(req.query.template || plainObject(req.body).order_template || "").trim();
    if (!profiles.length) {
      return {
        profile: "",
        profiles: [],
        template: requestedTemplate,
        used: 0,
        total_used: 0,
        max: 0,
        remaining: 0,
        reached: false,
        instances: [],
      };
    }

    const usages = await Promise.all(profiles.map((name) => currentProfileUsage(req, name)));
    const instances = usages.flatMap((usage) => usage.instances);
    const used = usages.reduce((total, usage) => total + Number(usage.used), 0);
    const max = usages.reduce((total, usage) => total + Number(usage.max), 0);
    if (profiles.length === 1) return usages[0];
    return {
      profile: "",
      profiles,
      template: requestedTemplate,
      used,
      total_used: used,
      max,
      remaining: Math.max(0, max - used),
      reached: max > 0 && used >= max,
      instances,
    };
  }

  async function validateOrderTemplate(req, res, profile = "") {
    const requestedName = String(req.body.order_template || "").trim();
    if (!requestedName) {
      res.status(400).json({ code: "template_required", detail: "An existing order template is required" });
      return false;
    }
    const entry = await templateEntryForRequest(req, profile, requestedName);
    if (!entry) {
      res.status(404).json({ code: "template_not_found", detail: "Order template not found" });
      return false;
    }
    if (!orderTemplateEnabled(entry.template.saashup_enabled, true)) {
      res.status(403).json({ code: "template_disabled", detail: `Template "${entry.name}" is disabled for orders` });
      return false;
    }
    if (!String(entry.template.image || '').trim() || !String(entry.template.version || '').trim()) {
      res.status(400).json({ code: "template_image_required", detail: "The order template must specify an image and version" });
      return false;
    }
    return entry;
  }

  function hasMounts(data) {
    return ['volume_source', 'volume_name', 'bind_host_path', 'bind_container_path', 'bind_read_only', 'mounts', 'volumes', 'binds'].some((key) => {
      const value = data?.[key];
      return Array.isArray(value) ? value.some((item) => item !== '' && item != null) : value != null && value !== '' && value !== false;
    });
  }

  function orderDataFromTemplate(body, entry, config, email) {
    const template = plainObject(entry.template);
    const pairs = (values, keys) => Array.isArray(values) ? values.map((value) => {
      const item = plainObject(value);
      return [keys.map((key) => item[key]).find((value) => value != null) || '', item.value ?? ''];
    }).filter(([key]) => key) : [];
    const env = pairs(template.env, ['var_name', 'key', 'name']);
    const labels = pairs(template.labels, ['key', 'name']);
    const ports = Array.isArray(template.ports) ? template.ports : [];
    const volumes = Array.isArray(template.volumes) ? template.volumes.filter((v) => v && (v.source || v.key)) : [];
    const binds = Array.isArray(template.binds) ? template.binds.filter((b) => b && (b.host_path || b.host || b.key) && (b.container_path || b.container || b.value)) : [];
    const volumeName = (instance, index) => `${String(instance || 'instance').split('.')[0]}-${index === 0 ? 'data' : `data-${index + 1}`}`;
    const health = plainObject(template.healthcheck);
    const instance = String(body.instance || '').trim();
    const domain = String(config.domain || '').trim().replace(/^\.+|\.+$/g, '');
    const dnsName = body.dns_name || (instance && domain && !instance.includes('.') ? `${instance}.${domain}` : instance);
    return {
      ...config, instance: body.instance, dns_name: dnsName, wait: body.wait,
      order_request: 'true', order_template: entry.name, saashup_owner: email || '',
      image: template.image, version: template.version, network: template.network,
      traefik: template.traefik, log_driver: template.log_driver, log_driver_options: template.log_driver_options,
      template_url: template.template_url || template.saashup_template_url, max_instances: template.max_instances,
      healthcheck_test: Array.isArray(health.test) ? health.test.at(-1) : health.test,
      healthcheck_interval: health.interval, healthcheck_timeout: health.timeout,
      healthcheck_retries: health.retries, healthcheck_start_period: health.start_period,
      var_env_key: env.map(([key]) => key), var_env_value: env.map(([, value]) => value),
      label_key: labels.map(([key]) => key), label_value: labels.map(([, value]) => value),
      port_value: ports.length ? ports.map((port) => port?.value || port?.key || port?.private_port || port).slice(0, 1) : (template.port_value ? [template.port_value] : []),
      volume_source: volumes.map((v) => v.source ?? v.key),
      volume_name: volumes.map((v, index) => {
        const name = v.name ?? v.value;
        const generated = [volumeName('instance', index), volumeName(entry.name, index), ...(template.instance ? [volumeName(template.instance, index)] : [])];
        return !name || generated.includes(String(name)) ? volumeName(body.instance, index) : name;
      }),
      bind_host_path: binds.map((b) => b.host_path ?? b.host ?? b.key),
      bind_container_path: binds.map((b) => b.container_path ?? b.container ?? b.value),
      bind_read_only: binds.map((b) => b.read_only || b.readonly ? 'true' : 'false'),
      mounts: [], binds: [], volumes: [],
    };
  }

  return {
    currentUsage,
    hasMounts,
    orderDataFromTemplate,
    validateOrderTemplate,
  };
}

function registerOrderRoutes(app, {
  currentUsage,
}) {
  app.get("/order/limit", async (req, res) => {
    let usage;
    try { usage = await currentUsage(req, req.query.profile || req.query.config_profile || ""); }
    catch { return res.status(503).json({ code: 'enrollment_instance_limit_unavailable', detail: 'Unable to verify the instance limit for this enrollment.' }); }
    usage.instances = (usage.instances || []).map((item) => {
      const progress = creationProgressFor(item.dns_name || item.instance);
      return progress ? { ...item, progress } : item;
    });
    const pending = String(req.query.pending || "").trim();
    if (pending) {
      const pendingProgress = creationProgressFor(pending);
      if (pendingProgress) usage.pending_progress = pendingProgress;
    }
    res.json(usage);
  });
}

module.exports = { createOrderHelpers, registerOrderRoutes };
