function imageDisplayName(image) {
  const ref = String(image || '').trim().split('@')[0];
  const last = ref.slice(ref.lastIndexOf('/') + 1);
  return last.replace(/:[^:]*$/, '');
}

function templateNames(template = {}) {
  const displayName = typeof template.display_name === 'string' ? template.display_name.trim() : '';
  const aliases = Array.isArray(template.aliases) ? template.aliases : [];
  return {
    display_name: displayName || imageDisplayName(template.image),
    aliases: aliases.filter(value => typeof value === 'string').map(value => value.trim()).filter(Boolean),
  };
}

function validTemplateNames(template) {
  return (template.display_name === undefined || (typeof template.display_name === 'string' && template.display_name.length <= 120))
    && (template.aliases === undefined || (Array.isArray(template.aliases) && template.aliases.length <= 20 && template.aliases.every(value => typeof value === 'string' && value.trim().length > 0 && value.length <= 120)));
}

module.exports = { imageDisplayName, templateNames, validTemplateNames };
