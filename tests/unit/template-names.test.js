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
});
