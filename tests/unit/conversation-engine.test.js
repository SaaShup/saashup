const { decide } = require('../../public/js/conversation-engine');

const tools = ['get_instances', 'get_templates', 'get_version', 'get_session_user', 'post_restart', 'post_delete'];
const context = { tools, instances: ['alpha.example.com', 'beta.example.com'] };

test('recognizes supported read requests and account help', () => {
  expect(decide('can  you list my instances ?', context)).toEqual({ name: 'get_instances', arguments: {} });
  expect(decide('can you list my instances ?', context)).toEqual({ name: 'get_instances', arguments: {} });
  expect(decide('Please show my instances?', context)).toEqual({ name: 'get_instances', arguments: {} });
  expect(decide('list my instances again ?', context)).toEqual({ name: 'get_instances', arguments: {} });
  expect(decide('what are my instances ?', context)).toEqual({ name: 'get_instances', arguments: {} });
  expect(decide('which are my templates?', context).name).toBe('get_templates');
  expect(decide('List templates', context)).toEqual({ name: 'get_templates', arguments: {} });
  expect(decide('Who am I?', context).name).toBe('get_session_user');
  expect(decide('What is the SaaShup version?', context).name).toBe('get_version');
  expect(decide('Hello', context).answer).toContain('list your instances');
});

test('tolerates one typo in read-only listing vocabulary', () => {
  for (const text of ['list my instnces', 'lits my instances', 'show my temlates', 'what are my instnces']) {
    const name = text.includes('temlates') ? 'get_templates' : 'get_instances';
    expect(decide(text, context).name).toBe(name);
  }
  expect(decide('restart alpha.exampel.com', context).name).toBeUndefined();
  expect(decide('restar alpha.example.com', context).name).toBeUndefined();
  expect(decide('delete alpha.example.com', { ...context, instances: ['alpha.exampel.com'] }).name).toBeUndefined();
  expect(decide('do not list my instnces', context).name).toBeUndefined();
});

test('only proposes an explicit action for one exact listed instance', () => {
  expect(decide('restart alpha.example.com', context)).toEqual({ name: 'post_restart', arguments: { body: { instance: 'alpha.example.com', restart_mode: 'instance', operate_action: 'restart' } } });
  expect(decide('delete alpha.example.com', context).name).toBe('post_delete');
  expect(decide('Could you please delete alpha.example.com?', context).name).toBe('post_delete');
  expect(decide('Please stop alpha.example.com', context).arguments.body.operate_action).toBe('stop');
  for (const text of ['restart alpha.example.com.evil', 'restart alpha.example.com and beta.example.com', 'do not restart alpha.example.com', 'do   not restart alpha.example.com', 'restart and delete alpha.example.com', 'restart unknown']) {
    expect(decide(text, context).name).toBeUndefined();
  }
  expect(decide('restart alpha.example.com', { tools, instances: [] }).answer).toContain('list your instances');
  expect(decide('delete alpha.example.com', { tools: [], instances: context.instances }).answer).toContain('not available');
});

test('never executes informational, hypothetical, or qualified action requests', () => {
  for (const text of [
    'How do I delete alpha.example.com?',
    'What happens if I delete alpha.example.com?',
    'Should I restart alpha.example.com?',
    'If needed, delete alpha.example.com',
    'delete alpha.example.com if it is stopped',
    'Can you explain how to delete alpha.example.com?',
    'delete alpha.example.com and tell me what happens',
    'Please do not delete alpha.example.com',
  ]) expect(decide(text, context).name, text).toBeUndefined();
});
