const messages = {
  template_not_found: 'The selected template was not found. Ask the assistant to list the available templates.',
  template_disabled: 'The selected template is disabled for orders.',
  template_image_required: 'The selected template has no image or version configured.',
  template_profile_mismatch: 'The selected template belongs to a different profile.',
  max_instances_reached: 'The instance limit has been reached.',
  payment_setup_required: 'Complete payment setup before ordering this template.',
  payment_check_unavailable: 'Payment verification is unavailable. Please try again later.',
};
module.exports = { assistantErrorMessage: code => messages[code] || '' };
