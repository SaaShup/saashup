// Select the highest stable semantic-version Git tag, then increment its minor version.
function nextVersion(refs) {
  let highest;
  for (const line of String(refs || '').split('\n')) {
    const match = /\srefs\/tags\/v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(line);
    if (!match) continue;
    const parts = match.slice(1).map(BigInt);
    if (!highest) { highest = parts; continue; }
    for (let i = 0; i < parts.length; i++) {
      if (parts[i] === highest[i]) continue;
      if (parts[i] > highest[i]) highest = parts;
      break;
    }
  }
  const version = highest ? `v${highest[0]}.${highest[1] + 1n}.0` : 'v1.0.0';
  if (version.length > 128) throw new Error('Next version exceeds the maximum Docker tag length');
  return version;
}
module.exports = { nextVersion };
