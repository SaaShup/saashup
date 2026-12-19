const { traefikEnabled } = require('../lib/docker');
const { resolveEnrollmentProfile } = require('../lib/enrollment-profile');

function prepareEnrollmentDns(body, config) {
  if (!traefikEnabled(body)) return null;
  const raw = String(body.dns_name || body.instance || '').trim();
  if (!raw) return null;
  const domain = String(config.domain || '').trim().replace(/^\.+|\.+$/g, '');
  let hostname, suffix;
  try { const url = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`); hostname = url.hostname; suffix = `${url.pathname === '/' ? '' : url.pathname}${url.search}${url.hash}`; }
  catch { return { code: 'enrollment_dns_invalid', detail: 'Enter a valid DNS name.' }; }
  if (!hostname.includes('.')) {
    if (!domain) return { code: 'enrollment_domain_required', detail: 'The selected profile needs a domain for this instance.' };
    body.dns_name = `${hostname}.${domain}${suffix}`;
  }
  return null;
}

function requesterEmailFor(authUser) {
  return String(authUser.email || authUser.user || '').trim().toLowerCase();
}

function registerOperationRoutes(app, {
  enrollmentInstanceLimit,
  templateNameFromEnrollmentData,
  paymentGuard,
  paymentInventory,
  stripeConfigured = () => false,
  buyerPayments,
  authorization,
  asyncOperation,
  authRedirectPayloadFromContainer,
  authRedirectRequested,
  authUserFromRequest,
  bindPayloadsFromForm,
  canCreatePublicImage,
  containerConfigConflict,
  isAdminAllowed,
  currentEnrollmentUsage,
  currentUsage,
  deleteContainerVolumes,
  deleteDnsRecord,
  deleteVolumesEnabled,
  dockerHosts,
  exactContainerNameMatches,
  hostIdQuery,
  hostName,
  instanceShort,
  isContainerRunning,
  labelMapFromContainer,
  templateLabelValue,
  logLine,
  PaaShupClient,
  oidcAuth,
  recordEnrollment,
  recreateContainers,
  requestContainerOperation,
  selectedProfileConfig,
  unregisterAuthRedirects,
  updateEnrollmentInstanceStatus,
  validateEnrollmentTemplate,
  validateOrderTemplate,
  hasMounts,
  orderDataFromTemplate,
  valueText,
  waitForContainerStopped,
  waitForHostReady,
  waitForRequest,
  createInstance,
}) {
  function removeImageEnabled(data) {
    return data.remove_image === true || data.remove_image === "true" || data.remove_image === "on";
  }

  function imageNameFromRef(ref) {
    const text = String(ref || "");
    if (!text) return "";
    const slash = text.lastIndexOf("/");
    const colon = text.lastIndexOf(":");
    return colon > slash ? text.slice(0, colon) : text;
  }

  function imageRecordMatchesName(image, requestedName) {
    const requested = imageNameFromRef(requestedName).toLowerCase();
    return [image?.name, image?.display]
      .map(valueText)
      .map(imageNameFromRef)
      .some((name) => name.toLowerCase() === requested);
  }

  async function deleteOneContainer(client, data, container, instanceName = "", { deleteDns = true } = {}) {
    const name = instanceName || valueText(container.display || container.name);
    if (isContainerRunning(container)) {
      await client.request("PATCH", "/api/plugins/docker/containers/", { body: [{ id: container.id, operation: "stop" }] });
      logLine(`DELETE : container ${instanceShort(name)} stop requested id=${container.id}`);
      await waitForContainerStopped(client, container.id, `${hostName(container)}/${valueText(container.display || container.name)}`);
    }
    const containerLabels = labelMapFromContainer(container);
    const authPayload = authRedirectPayloadFromContainer(containerLabels, valueText(container.name || container.display));
    if (authPayload) {
      await unregisterAuthRedirects(client, authPayload, "DELETE");
    } else if (authRedirectRequested(containerLabels)) {
      logLine(`DELETE : redirect urls skipped for ${instanceShort(name)} reason=no-public-url`);
    }
    await client.request("DELETE", `/api/plugins/docker/containers/${container.id}/`, { expected: [200, 202, 204] });
    logLine(`DELETE : container ${instanceShort(name)} deleted id=${container.id}`);
    if (deleteVolumesEnabled(data)) await deleteContainerVolumes(client, container);
    if (deleteDns) await deleteDnsRecord(client, { ...data, instance: name });
  }

  async function deleteByImage(client, data) {
    const hostFilter = await hostIdQuery(client, data.tag);
    const images = (await client.list("/api/plugins/docker/images/", { name: data.image, limit: 200, ...hostFilter }))
      .filter((image) => imageRecordMatchesName(image, data.image));
    if (!images.length) {
      logLine(`DELETE : cannot delete image ${data.image || ""}, expected at least 1 image got 0`);
      return;
    }

    const containersById = new Map();
    for (const image of images) {
      const containers = await client.list("/api/plugins/docker/containers/", { image_id: image.id, limit: 200 });
      containers.forEach((container) => containersById.set(container.id, container));
    }

    if (!containersById.size) {
      logLine(`DELETE : no containers found for image ${data.image}`);
      return;
    }

    for (const container of containersById.values()) {
      await deleteOneContainer(client, data, container);
    }

    logLine(`DELETE : ${containersById.size} container${containersById.size === 1 ? "" : "s"} deleted for image ${data.image}`);
    if (!removeImageEnabled(data)) return;

    for (const image of images) {
      await client.request("DELETE", `/api/plugins/docker/images/${image.id}/`, { expected: [200, 202, 204] });
      logLine(`DELETE : image ${valueText(image.name) || data.image}:${valueText(image.version) || ""} deleted id=${image.id}`);
    }
  }

  async function runDeleteOperation(req, data) {
    const client = new PaaShupClient(data);
    if (data.delete_mode === "image") {
      await deleteByImage(client, data);
      return;
    }
    const hostFilter = await hostIdQuery(client, data.tag);
    const matches = exactContainerNameMatches(await client.list("/api/plugins/docker/containers/", { name: instanceShort(data.instance), ...hostFilter }), data.instance);
    if (matches.length !== 1) {
      const message = `DELETE : cannot delete ${instanceShort(data.instance)}, expected 1 container got ${matches.length}`;
      logLine(message);
      throw Object.assign(new Error(message), { statusCode: matches.length ? 409 : 404 });
    }
    await deleteOneContainer(client, data, matches[0], data.instance);
  }

  async function prepareEnrollment(req, res, profile, data) {
    if (!await validateEnrollmentTemplate(req, res, profile, data)) return false;
    try {
      await recordEnrollment(req, profile, data);
      return true;
    } catch (error) {
      res.status(502).json({ code: "template_catalog_sync_failed", detail: error.message || "Image catalog sync failed." });
      return false;
    }
  }

  async function createHandler(req, res) {
    if (oidcAuth.enabled && !authorization.isAdmin(req) && ![true, "true"].includes(req.body.order_request) && ![true, "true"].includes(req.body.enroll_request)) {
      return res.status(403).json({ detail: "Administrator access required" });
    }
    const enrolling = req.body.enroll_request === true || req.body.enroll_request === 'true';
    if (enrolling && (req.body.order_request === true || req.body.order_request === 'true')) return res.status(400).json({ code: 'invalid_creation_mode', detail: 'Choose either order or enrollment' });
    if (enrolling && !(canCreatePublicImage?.(req) || isAdminAllowed?.(req))) return res.status(403).json({ code: 'public_image_disabled', detail: 'Only administrators can create or enroll images.' });
    if (enrolling && bindPayloadsFromForm(req.body).length) return res.status(400).json({ code: 'bind_mount_not_allowed', detail: 'Bind mounts are not allowed for enrollment. Use a named Docker volume like flowg-data:/data.' });
    if (enrolling) {
      let resolved;
      try { resolved = resolveEnrollmentProfile(selectedProfileConfig, req.body.profile || req.body.config_profile); }
      catch (error) { return res.status(error.status || 500).json({ code: error.code, detail: error.message, ...(error.profiles && { profiles: error.profiles }) }); }
      req.body.profile = req.body.config_profile = resolved.name;
      const dnsError = prepareEnrollmentDns(req.body, resolved.config);
      if (dnsError) return res.status(400).json(dnsError);
    }
    let data = selectedProfileConfig(req.body);
    if (oidcAuth.enabled && !authorization.isAdmin(req)) {
      const trusted = authorization.trustedProfile(req.body);
      for (const key of ['netbox', 'token', 'proxy', 'profiles']) data[key] = trusted[key];
    }
    const authUser = authUserFromRequest(req);
    const requesterEmail = requesterEmailFor(authUser);
    data.saashup_owner = authUser.email || "";
    let orderProfile = data.profile || data.config_profile || "";
    const isOrderRequest = req.body.order_request === "true" || req.body.order_request === true;
    const isEnrollRequest = req.body.enroll_request === "true" || req.body.enroll_request === true;
    if (isEnrollRequest) {
      const trustedLimits = selectedProfileConfig({ profile: orderProfile, config_profile: orderProfile });
      data.cpu_limit = Number(trustedLimits.cpu_limit ?? 0);
      data.memory_limit = Number(trustedLimits.memory_limit ?? 0);
    }
    let billingRequired = false;
    let quotaTemplate = isEnrollRequest ? templateNameFromEnrollmentData?.(data) : '';
    if (isOrderRequest) {
      if (hasMounts(req.body)) return res.status(400).json({ code: 'mount_not_allowed', detail: 'Mounts are not allowed for orders' });
      const entry = await validateOrderTemplate(req, res, orderProfile);
      if (entry) {
        quotaTemplate = entry.name;
        const defaultProfile = selectedProfileConfig({});
        const templateProfile = String(entry.template.config_profile || entry.template.profile || defaultProfile.profile || defaultProfile.config_profile || '').trim();
        const requestedProfile = String(req.body.profile || req.body.config_profile || '').trim();
        if (templateProfile && requestedProfile && templateProfile !== requestedProfile) {
          return res.status(403).json({ code: 'template_profile_mismatch', detail: 'The selected profile does not match the order template.' });
        }
        orderProfile = templateProfile || orderProfile;
        if ((req.body.image && req.body.image !== entry.template.image) || (req.body.version && req.body.version !== entry.template.version)) {
          return res.status(403).json({ code: 'template_image_mismatch', detail: 'The image and version must match the order template' });
        }
        const profile = orderProfile;
        const trustedProfile = selectedProfileConfig(profile ? { profile, config_profile: profile } : {});
        if (trustedProfile.payment_required === true) {
          billingRequired = true;
          try {
            if (!buyerPayments || !await buyerPayments.readyForOrder(req.paymentIdentity)) {
              return res.status(402).json({ code: 'payment_setup_required', detail: 'Add a verified card and complete your billing details before ordering.', payment_url: '/payment-methods' });
            }
          } catch {
            return res.status(503).json({ code: 'payment_check_unavailable', detail: 'Payment verification is unavailable. Please try again later.' });
          }
        }
        data = orderDataFromTemplate(req.body, entry, selectedProfileConfig(profile ? { profile, config_profile: profile } : {}), authUser.email);
      } else return;
    }
    if ((isOrderRequest || isEnrollRequest) && enrollmentInstanceLimit) {
      const config = selectedProfileConfig({ profile: orderProfile, config_profile: orderProfile });
      try {
        const maximum = enrollmentInstanceLimit.limit(config);
        if (maximum !== null) {
          if ([true, 'true', 'on'].includes(data.all_hosts)) return res.status(400).json({ code: 'enrollment_limit_all_hosts_unsupported', detail: 'Creating on all hosts is unavailable when an enrollment instance limit is set.' });
          req.releaseEnrollmentInstanceLimit = enrollmentInstanceLimit.acquire(config, orderProfile, quotaTemplate);
          const used = await enrollmentInstanceLimit.count(config, quotaTemplate);
          if (used >= maximum) return res.status(429).json({ code: 'enrollment_instance_limit_reached', detail: 'The instance limit for this enrollment has been reached.', max_instances: maximum, used_instances: used });
        }
      } catch (error) {
        return res.status(error.status === 409 ? 409 : 503).json({ code: 'enrollment_instance_limit_unavailable', detail: error.status === 409 ? error.message : 'Unable to verify the instance limit for this enrollment.' });
      }
    }
    const usage = await currentUsage(req, orderProfile);
    if (isEnrollRequest && !(canCreatePublicImage?.(req) || isAdminAllowed?.(req))) {
      return res.status(403).json({
        code: "public_image_disabled",
        detail: "Only administrators can create or enroll images.",
      });
    }
    if (isEnrollRequest && bindPayloadsFromForm(data).length) {
      return res.status(400).json({
        code: "bind_mount_not_allowed",
        detail: "Bind mounts are not allowed for enrollment. Use a named Docker volume like flowg-data:/data.",
      });
    }
    const configConflict = containerConfigConflict?.(data);
    if (configConflict) {
      logLine(`CREATE : rejected ${valueText(data.instance) || "instance"} ${configConflict.detail}`);
      return res.status(400).json(configConflict);
    } else {
      const enrollUsage = isEnrollRequest ? await currentEnrollmentUsage(req, orderProfile) : { reached: false };
      if (isOrderRequest && usage.reached) {
        return res.status(429).json({
          code: "max_instances_reached",
          detail: `You have reached your maximum of ${usage.max} instance${usage.max === 1 ? "" : "s"} for this config.`,
          max_instances: usage.max,
          used_instances: usage.used,
          requester_email: requesterEmail,
        });
      }
      if (isEnrollRequest && enrollUsage.reached) {
        return res.status(429).json({
          code: "enrollment_limit_reached",
          detail: `You have reached your maximum of ${enrollUsage.max} enrolled image${enrollUsage.max === 1 ? "" : "s"} for this config.`,
          enrollment_limit: enrollUsage.max,
          used_enrollments: enrollUsage.used,
          requester_email: requesterEmail,
        });
      }
      const executeCreate = async () => {
        const operationContext = { isOrderRequest, isEnrollRequest, orderProfile, authUser, billingRequired };
        if (waitForRequest(data)) {
          try {
            req.paymentGuardStarted = true;
            req.enrollmentInstanceLimitStarted = true;
            const ready = await createInstance(req, data, operationContext);
            if (ready) req.enrollmentInstanceLimitConfirmed = true;
            if (!ready && req.paymentGuardNoContainer) req.paymentGuardStarted = false;
            if (!ready && req.paymentGuardNoContainer) req.enrollmentInstanceLimitStarted = false;
            if (ready && req.releasePaymentGuard) {
              try { req.paymentGuardConfirmed = await paymentInventory.hasObservedInstance([req.paymentIdentity.email], data.instance || data.dns_name); } catch { /* Keep lock if inventory is uncertain. */ }
            }
            return res.status(ready ? 200 : 422).json({ status: ready ? "finished" : "failed" });
          } catch (error) {
            if (req.paymentGuardNoContainer) req.paymentGuardStarted = false;
            if (req.paymentGuardNoContainer) req.enrollmentInstanceLimitStarted = false;
            isEnrollRequest && updateEnrollmentInstanceStatus(req, orderProfile, data.template_name || data.order_template || data.instance || "", "failed");
            logLine(`ERROR : ${error.message || "operation failed"} payload=${JSON.stringify(error.payload || {}).slice(0, 240)}`);
            return res.status(error.statusCode || 502).json({ detail: error.message || "operation failed", payload: error.payload });
          }
        }

        req.paymentGuardDeferred = Boolean(req.releasePaymentGuard);
        req.enrollmentInstanceLimitDeferred = Boolean(req.releaseEnrollmentInstanceLimit);
        asyncOperation(res, async () => {
          req.paymentGuardStarted = true;
          req.enrollmentInstanceLimitStarted = true;
          try {
            const ready = await createInstance(req, data, operationContext);
            if (ready) req.enrollmentInstanceLimitConfirmed = true;
            if (!ready && req.paymentGuardNoContainer) req.paymentGuardStarted = false;
            if (!ready && req.paymentGuardNoContainer) req.enrollmentInstanceLimitStarted = false;
            if (ready && req.releasePaymentGuard) {
              try { req.paymentGuardConfirmed = await paymentInventory.hasObservedInstance([req.paymentIdentity.email], data.instance || data.dns_name); } catch { /* Keep lock if inventory is uncertain. */ }
            }
          } catch (error) {
            if (req.paymentGuardNoContainer) req.paymentGuardStarted = false;
            if (req.paymentGuardNoContainer) req.enrollmentInstanceLimitStarted = false;
            isEnrollRequest && updateEnrollmentInstanceStatus(req, orderProfile, data.template_name || data.order_template || data.instance || "", "failed");
            throw error;
          } finally {
            if (req.releasePaymentGuard && (!req.paymentGuardStarted || req.paymentGuardConfirmed)) await req.releasePaymentGuard();
            if (req.releaseEnrollmentInstanceLimit && (!req.enrollmentInstanceLimitStarted || req.enrollmentInstanceLimitConfirmed)) req.releaseEnrollmentInstanceLimit();
          }
        });
      };
      return isEnrollRequest ? (await prepareEnrollment(req, res, orderProfile, data) ? executeCreate() : undefined) : executeCreate();
    }
  }

  async function guardedCreate(req, res) {
    if (paymentGuard && oidcAuth.enabled && !req.paymentIdentity) {
      let configured = true;
      try { configured = stripeConfigured(); } catch { /* Fail closed. */ }
      return configured ? res.status(403).json({ code: "payment_identity_required", detail: "Sign in with a verified email before creating an instance." }) : createWithPaymentGuard(req, res);
    }
    return createWithPaymentGuard(req, res);
  }

  async function createWithPaymentGuard(req, res) {
    if (paymentGuard && req.paymentIdentity) {
      try { req.releasePaymentGuard = await paymentGuard.acquire(req.paymentIdentity, "create-instance"); }
      catch (error) { return res.status(error.status || 503).json({ code: "payment_operation_in_progress", detail: error.status ? error.message : "Unable to coordinate instance creation." }); }
    }
    try { return await createHandler(req, res); }
    finally {
      if (req.releasePaymentGuard && !req.paymentGuardDeferred && (!req.paymentGuardStarted || req.paymentGuardConfirmed)) await req.releasePaymentGuard();
      if (req.releaseEnrollmentInstanceLimit && !req.enrollmentInstanceLimitDeferred && (!req.enrollmentInstanceLimitStarted || req.enrollmentInstanceLimitConfirmed)) req.releaseEnrollmentInstanceLimit();
    }
  }

  app.post("/create", oidcAuth.loginRequired, guardedCreate);

  app.post("/recreate", authorization.requireProtectedAdmin, async (req, res) => {
    const data = selectedProfileConfig(req.body);
    if (waitForRequest(req.body)) {
      return String(data.image || '').trim() && String(data.version || '').trim()
        ? recreateAndWait(data, res)
        : res.status(400).json({ detail: 'Image and version are required' });
    }
    asyncOperation(res, () => recreateContainers(data));
  });

  async function recreateAndWait(data, res) {
    try {
      const ready = await recreateContainers(data);
      return res.status(ready ? 200 : 422).json({ status: ready ? 'finished' : 'failed' });
    } catch (error) {
      logLine(`RECREATE : failed ${error.message || 'operation failed'}`);
      return res.status(error.statusCode || 502).json({ status: 'failed', detail: error.message || 'operation failed' });
    }
  }

  app.post("/restart", authorization.requireProtectedLogin, async (req, res) => {
    const wait = waitForRequest(req.body);
    const runAndWait = async (client, container, operation) => {
      const events = [];
      try {
        const ready = await requestContainerOperation(client, container, operation, operation.toUpperCase(), (event) => events.push(event));
        return ready ? res.json({ status: "finished", events }) : res.status(504).json({ code: "operation_timeout", status: "timeout", events });
      } catch (error) {
        logLine(`ERROR : ${error.message || "operation failed"}`);
        return res.status(error.statusCode || 502).json({ code: "operation_failed", status: "failed" });
      }
    };
    if (!authorization.isProtectedAdmin(req)) {
      const operation = req.body.operate_action || "restart";
      if (req.body.restart_mode !== "instance" || !req.body.instance || !["start", "stop", "restart", "kill"].includes(operation)) {
        return res.status(403).json({ detail: "Only actions on an owned instance are permitted" });
      }
      if (wait && operation !== "restart") return res.status(400).json({ code: "invalid_wait_operation" });
      try {
        const data = authorization.trustedProfile(req.body);
        const client = new PaaShupClient(data);
        const hostFilter = await hostIdQuery(client, data.tag);
        if (hostFilter.host_id === "__none__") return res.status(404).json({ detail: "Instance not found" });
        const matches = exactContainerNameMatches(await client.list("/api/plugins/docker/containers/", { name: instanceShort(req.body.instance), ...hostFilter }), req.body.instance);
        if (matches.length !== 1 || !authorization.ownsContainer(req, matches[0], data)) return res.status(404).json({ detail: "Instance not found" });
        return wait ? runAndWait(client, matches[0], "restart") : asyncOperation(res, () => requestContainerOperation(client, matches[0], operation, operation.toUpperCase()));
      } catch (error) {
        return res.status(error.statusCode || 502).json({ detail: error.message || "Instance lookup failed" });
      }
    }
    const data = selectedProfileConfig(req.body);
    const restartAndWait = async () => {
      if (data.restart_mode !== "instance" || !data.instance || (data.operate_action && data.operate_action !== "restart")) {
        return res.status(400).json({ code: "invalid_wait_operation" });
      }
      try {
        const client = new PaaShupClient(data);
        const hostFilter = await hostIdQuery(client, data.tag);
        if (hostFilter.host_id === "__none__") return res.status(404).json({ code: "instance_not_found" });
        const matches = exactContainerNameMatches(await client.list("/api/plugins/docker/containers/", { name: instanceShort(data.instance), ...hostFilter }), data.instance);
        return matches.length === 1 ? runAndWait(client, matches[0], "restart") : res.status(404).json({ code: "instance_not_found" });
      } catch (error) {
        return res.status(error.statusCode || 502).json({ code: "operation_failed" });
      }
    };
    const restartAsync = () => { asyncOperation(res, async () => {
      const operation = ["start", "stop", "restart", "kill"].includes(data.operate_action) ? data.operate_action : "restart";
      const logPrefix = operation.toUpperCase();
      const client = new PaaShupClient(data);
      const hostFilter = await hostIdQuery(client, data.tag);
      if (hostFilter.host_id === "__none__") return logLine(`${logPrefix} : no Docker hosts found with tag ${data.tag}`);
      let containers = [];
      if (data.restart_mode === "instance") {
        containers = exactContainerNameMatches(await client.list("/api/plugins/docker/containers/", { name: instanceShort(data.instance), ...hostFilter }), data.instance);
      } else {
        const images = await client.list("/api/plugins/docker/images/", { name: data.image, version: data.restart_version, limit: 200, ...hostFilter });
        for (const image of images) containers.push(...await client.list("/api/plugins/docker/containers/", { image_id: image.id, limit: 200 }));
      }
      for (const container of containers) await requestContainerOperation(client, container, operation, logPrefix);
      logLine(`${logPrefix} : finished ${operation} loop`);
    }); };
    return wait ? restartAndWait() : restartAsync();
  });

  async function deleteHandler(req, res) {
    if (!authorization.isProtectedAdmin(req)) {
      if (!req.body.instance || (req.body.delete_mode && req.body.delete_mode !== "instance")) return res.status(403).json({ detail: "Only deleting an owned instance is permitted" });
      try {
        const data = authorization.trustedProfile(req.body);
        const client = new PaaShupClient(data);
        const hostFilter = await hostIdQuery(client, data.tag);
        if (hostFilter.host_id === "__none__") return res.status(404).json({ detail: "Instance not found" });
        const matches = exactContainerNameMatches(await client.list("/api/plugins/docker/containers/", { name: instanceShort(req.body.instance), ...hostFilter }), req.body.instance);
        if (matches.length !== 1 || !authorization.ownsContainer(req, matches[0], data)) return res.status(404).json({ detail: "Instance not found" });
        const recordedDns = String(templateLabelValue(labelMapFromContainer(matches[0]), "dns_name") || "").trim();
        const requested = String(req.body.instance).trim().toLowerCase();
        const identities = [matches[0].name, matches[0].display, matches[0].container_name, matches[0].container, recordedDns]
          .map((value) => valueText(value).trim().toLowerCase()).filter(Boolean);
        if (!identities.includes(requested)) return res.status(404).json({ detail: "Instance not found" });
        const deleteOwned = () => deleteOneContainer(client, { ...data, delete_volumes: false }, matches[0], recordedDns || valueText(matches[0].name || matches[0].display), { deleteDns: Boolean(recordedDns) });
        const deleteOwnedAndWait = async () => {
          await deleteOwned();
          return res.json({ status: "finished" });
        };
        const deleteOwnedAsync = () => {
          req.deletionGuardDeferred = Boolean(req.releaseDeletionGuard);
          return asyncOperation(res, async () => {
            try { await deleteOwned(); } finally { await req.releaseDeletionGuard?.(); }
          });
        };
        return waitForRequest(req.body) ? await deleteOwnedAndWait() : deleteOwnedAsync();
      } catch (error) {
        return res.status(error.statusCode || 502).json({ detail: error.message || "Instance deletion failed" });
      }
    }
    const data = selectedProfileConfig(req.body);
    const deleteAndWait = async () => {
      try {
        await runDeleteOperation(req, data);
        return res.status(200).json({ status: "finished" });
      } catch (error) {
        logLine(`ERROR : ${error.message || "operation failed"} payload=${JSON.stringify(error.payload || {}).slice(0, 240)}`);
        return res.status(error.statusCode || 502).json({ detail: error.message || "operation failed", payload: error.payload });
      }
    };
    const deleteAsync = () => {
      req.deletionGuardDeferred = Boolean(req.releaseDeletionGuard);
      asyncOperation(res, async () => {
        try { await runDeleteOperation(req, data); } finally { await req.releaseDeletionGuard?.(); }
      });
    };
    return waitForRequest(data) ? deleteAndWait() : deleteAsync();
  }

  app.post("/delete", authorization.requireProtectedLogin, async (req, res) => {
    if (paymentGuard && req.paymentIdentity) {
      try { req.releaseDeletionGuard = await paymentGuard.acquire(req.paymentIdentity, "delete-instance"); }
      catch (error) { return res.status(error.status || 503).json({ code: "payment_operation_in_progress", detail: error.status ? error.message : "Unable to coordinate instance deletion." }); }
    }
    try { return await deleteHandler(req, res); }
    finally { await (req.deletionGuardDeferred ? undefined : req.releaseDeletionGuard?.()); }
  });

  app.post("/refresh-hosts", authorization.requireProtectedAdmin, (req, res) => {
    const data = selectedProfileConfig(req.body);
    asyncOperation(res, async () => {
      const client = new PaaShupClient(data);
      const hosts = await dockerHosts(client, data.tag);
      for (const host of hosts) {
        await client.request("PATCH", `/api/plugins/docker/hosts/${host.id}/`, { body: { operation: "refresh" } });
        logLine(`REFRESH_HOST : ${valueText(host.display || host.name)} refresh requested`);
        await waitForHostReady(client, host.id, valueText(host.display || host.name));
      }
      logLine("REFRESH_HOST : finished host refresh loop");
    });
  });
  return { guardedCreate };
}

module.exports = { registerOperationRoutes };
