// A deliberately limited intent parser. It never invents resource names or actions.
(function (root) {
  // Correct a single insertion, deletion, substitution, or adjacent transposition
  // only for vocabulary used by the strictly matched read-only listing grammar.
  const readWords = ['list', 'show', 'display', 'instances', 'containers', 'templates'];
  function oneTypo(a, b) {
    if (Math.abs(a.length - b.length) > 1) return false;
    if (a.length === b.length) {
      const differences = [];
      for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) differences.push(i);
      return differences.length === 1 || (differences.length === 2 && differences[1] === differences[0] + 1 && a[differences[0]] === b[differences[1]] && a[differences[1]] === b[differences[0]]);
    }
    const [shorter, longer] = a.length < b.length ? [a, b] : [b, a];
    let i = 0;
    while (i < shorter.length && shorter[i] === longer[i]) i++;
    return shorter.slice(i) === longer.slice(i + 1);
  }
  function correctReadWords(text) {
    return text.split(' ').map((word) => {
      if (readWords.includes(word)) return word;
      const matches = readWords.filter((candidate) => oneTypo(word, candidate));
      return matches.length === 1 ? matches[0] : word;
    }).join(' ');
  }
  function decide(text, { tools = [], instances = [] } = {}) {
    const input = String(text || '').trim().replace(/\s+/g, ' ');
    const normalized = input.toLowerCase().replace(/[?.!]+$/, '').trim();
    const available = (name) => tools.includes(name);
    if (/^(hi|hello|hey|help|what can you do)$/.test(normalized)) {
      return { answer: 'I can list your instances or templates, show your account or SaaShup version, and restart or delete an instance from your latest instance list. Try “list my instances”.' };
    }
    const read = correctReadWords(normalized).match(/^(?:(?:(?:can|could|would) you |please )?(?:list|show|display)(?: me)? (?:my |the |all )?(instances|containers|templates)(?: again)?|(?:what|which) (?:are|are all) (?:my |the |all )?(instances|containers|templates))$/);
    if (read) {
      const name = (read[1] || read[2]) === 'templates' ? 'get_templates' : 'get_instances';
      return available(name) ? { name, arguments: {} } : { answer: 'That request is not available for your account.' };
    }
    if (/^(?:what(?: is|'s) (?:the |my )?(?:saashup )?version|show (?:the )?version)$/.test(normalized)) return available('get_version') ? { name: 'get_version', arguments: {} } : { answer: 'That request is not available for your account.' };
    if (/^(?:who am i|show my account)$/.test(normalized)) return available('get_session_user') ? { name: 'get_session_user', arguments: {} } : { answer: 'That request is not available for your account.' };
    if (/\b(?:not|never|avoid|without|don't|dont|do not)\b/i.test(input)) return { answer: 'Please state the action you want to take. No changes were made.' };
    // Write actions must be a complete command, not merely contain an action
    // word and instance name (e.g. "what happens if I delete ...?").
    const command = normalized.match(/^(?:(?:please |(?:can|could|would) you (?:please )?))?(restart|delete|remove|stop|start|kill) (.+?)(?: please)?$/);
    if (!command) return { answer: 'I can help with instance lists, templates, account details, version, or an explicit instance action. Please rephrase your request.' };
    const action = command[1] === 'remove' ? 'delete' : command[1];
    const name = action === 'delete' ? 'post_delete' : 'post_restart';
    if (!available(name)) return { answer: 'That action is not available for your account.' };
    const matches = instances.filter((instance) => instance.toLowerCase() === command[2]);
    if (matches.length !== 1) return { answer: 'Please list your instances first, then specify exactly one instance name and action.' };
    const body = action === 'delete' ? { instance: matches[0], delete_mode: 'instance' } : { instance: matches[0], restart_mode: 'instance', operate_action: action };
    return { name, arguments: { body } };
  }
  if (typeof module !== 'undefined' && module.exports) module.exports = { decide };
  else root.SaashupConversation = { decide };
})(globalThis);
