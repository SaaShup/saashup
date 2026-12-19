const { templateNames, validTemplateNames } = require('../../lib/template-names');

describe('buyer-facing template names', () => {
  it('uses the final image component without a tag or digest as the default', () => {
    expect(templateNames({ image: 'registry.example:5000/curioo/city-guide:v1' })).toEqual({ display_name: 'city-guide', aliases: [] });
    expect(templateNames({ image: 'registry/tiles@sha256:abc' }).display_name).toBe('tiles');
  });
  it('exposes an explicit name and trimmed aliases', () => {
    expect(templateNames({ image: 'repo/guide', display_name: ' Guide ', aliases: [' audio guide ', 'city guide'] })).toEqual({ display_name: 'Guide', aliases: ['audio guide', 'city guide'] });
    expect(validTemplateNames({ aliases: [''] })).toBe(false);
    expect(validTemplateNames({ aliases: Array(21).fill('guide') })).toBe(false);
  });
  it('validates display names and alternative names at their boundaries', () => {
    expect(validTemplateNames({})).toBe(true);
    expect(validTemplateNames({ display_name: '', aliases: ['a'.repeat(120)] })).toBe(true);
    expect(validTemplateNames({ display_name: 'a'.repeat(121) })).toBe(false);
    expect(validTemplateNames({ display_name: 42 })).toBe(false);
    expect(validTemplateNames({ aliases: 'guide' })).toBe(false);
    expect(validTemplateNames({ aliases: [42] })).toBe(false);
    expect(validTemplateNames({ aliases: ['a'.repeat(121)] })).toBe(false);
    expect(templateNames({ aliases: [1, '', ' guide '] }).aliases).toEqual(['guide']);
    expect(templateNames().display_name).toBe('');
  });
});
