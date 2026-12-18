function registerRegistryWebhookRoutes(app, {
  imagesToKeepValue,
  logLine,
  recreateContainers,
  registryWebhookAllowed,
  registryWebhookEvents,
  registryWebhookTemplates,
  imageNameFromRef,
  sendImageUpgradeEmail,
  sendOrderReadyEmail,
  selectedProfileConfig,
  templatesForRequest,
  updateEnrollmentImageVersion,
}) {
  function templateMatchesRegistryWebhook(template, profile, image) {
    const templateProfile = String(template.config_profile || template.profile || profile || "").trim();
    const templateImage = imageNameFromRef(String(template.image || ""));
    const normalizedImage = String(image || "").trim().toLowerCase();
    return templateImage === normalizedImage && (!templateProfile || templateProfile === profile);
  }

  async function notificationTemplates(req, profile, image) {
    if (typeof templatesForRequest !== "function") return registryWebhookTemplates(profile, image);
    const templates = await templatesForRequest(req, profile, { ownerOnly: false });
    return Object.entries(templates)
      .map(([name, template]) => ({ name, template }))
      .filter((entry) => templateMatchesRegistryWebhook(entry.template, profile, image));
  }

  async function sendWebhookReadyNotifications(req, config, profile, event) {
    const templates = await notificationTemplates(req, profile, event.image);
    for (const { name, template } of templates) {
      const recipient = String(template.creator_email || "").trim();
      if (!recipient) continue;
      try {
        const sender = typeof sendImageUpgradeEmail === "function" ? sendImageUpgradeEmail : sendOrderReadyEmail;
        await sender({
          ...config,
          image: event.image,
          from_version: template.version || "",
          to_version: event.tag,
          version: event.tag,
          instance: template.instance || template.dns_name || name,
        }, recipient);
      } catch (error) {
        logLine(`EMAIL : ready notification failed for ${recipient} ${error.message || "smtp error"}`);
      }
    }
  }

  async function webhookImagesToKeep(req, profile, image) {
    if (req.query.images_to_keep !== undefined) return imagesToKeepValue(req.query.images_to_keep);
    const templates = await notificationTemplates(req, profile, image);
    const matching = templates.find(({ template }) => template.images_to_keep !== undefined);
    return imagesToKeepValue(matching?.template.images_to_keep);
  }

  function webhookImages(events) {
    return events.map((event) => `${event.image}:${event.tag}`).join(",") || "none";
  }

  function webhookAudit(req, events, outcome, reason = "") {
    const profile = req.params.profile || "";
    const reasonText = reason ? ` reason=${reason}` : "";
    logLine(`REGISTRY_WEBHOOK : ${outcome} profile=${profile}${reasonText} events=${events.length} images=${webhookImages(events)}`);
  }

  app.post([
    "/registry-webhook/:profile",
    "/registry-webhook/:profile/:secret",
    "/registry-webhook/:profile/:template/:secret",
  ], async (req, res) => {
    const events = registryWebhookEvents(req.body);
    webhookAudit(req, events, "received");
    let templates;
    try { templates = typeof templatesForRequest === "function" ? await templatesForRequest(req, req.params.profile, { ownerOnly: false }) : {}; }
    catch { return res.status(503).json({ detail: "Unable to verify webhook template." }); }
    if (!registryWebhookAllowed(req, events, templates)) {
      webhookAudit(req, events, "rejected", "invalid-secret");
      return res.status(403).json({ detail: "invalid webhook secret" });
    }
    const rawDelay = req.query?.delay;
    if (rawDelay !== undefined && (typeof rawDelay !== "string" || !/^\d+s?$/.test(rawDelay) || Number(rawDelay.replace(/s$/, "")) > 600)) {
      return res.status(400).json({ detail: "delay must be between 0 and 600 seconds, optionally followed by s" });
    }
    const delayMs = rawDelay === undefined ? 0 : Number(rawDelay.replace(/s$/, "")) * 1000;
    if (rawDelay !== undefined) {
      const message = `REGISTRY_WEBHOOK : delay profile=${req.params.profile || ""} seconds=${delayMs / 1000}`;
      logLine(message);
      console.log(message);
    }
    res.status(202).json({ status: "accepted" });
    const upgradeEvents = events.filter((event) => event.tag !== "latest");
    if (!upgradeEvents.length) {
      webhookAudit(req, events, "ignored", events.length ? "latest-tag" : "no-events");
      return;
    }
    const config = selectedProfileConfig({ profile: req.params.profile });
    const processEvents = () => Promise.resolve()
      .then(async () => {
        for (const event of upgradeEvents) {
          const imagesToKeep = await webhookImagesToKeep(req, req.params.profile, event.image);
          const ready = await recreateContainers({ ...config, image: event.image, version: event.tag, clean_name: false, remove_old_images: true, images_to_keep: imagesToKeep });
          if (ready) {
            await sendWebhookReadyNotifications(req, config, req.params.profile, event);
            if (updateEnrollmentImageVersion) await updateEnrollmentImageVersion(req, req.params.profile, event.image, event.tag);
          }
        }
      })
      .catch((error) => logLine(`REGISTRY_WEBHOOK : failed ${error.message}`));
    if (delayMs) {
      webhookAudit(req, events, "scheduled", `delay=${delayMs / 1000}s`);
      setTimeout(processEvents, delayMs);
    } else processEvents();
  });
}

module.exports = { registerRegistryWebhookRoutes };
