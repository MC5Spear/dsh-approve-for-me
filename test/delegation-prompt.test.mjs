import assert from 'node:assert/strict';
import test from 'node:test';
import {
  GUIDANCE_NAME,
  HOST_DELEGATION_NAME,
  PLUGIN_DELEGATION_NAME,
  STATUS_NAME,
  adaptPresentation,
  delegationTextOf,
  guidanceTextOf,
  statusTextOf,
} from '../lib/core/delegation-prompt.js';

const child = { id: 'sub', header: { id: 'sub', parentSession: 'root', origin: 'subagent' } };
const root = { id: 'root', header: { id: 'root' } };
const gateOf = (status) => ({ promptStateOf: (id) => (id === 'sub' ? { managed: true, status } : undefined) });
const baseContexts = () => [
  { name: 'working-directory', order: 100, text: 'cwd' },
  { name: 'approval:policy', order: 115, text: 'approval' },
  { name: HOST_DELEGATION_NAME, order: 120, text: 'host fixed sentence' },
];

test('委派句：已覆盖子会话替换宿主固定句，并在 approval:policy 后插入状态句', () => {
  const presentation = { contexts: baseContexts() };
  const changed = adaptPresentation(presentation, { session: child, gate: gateOf('covered'), cfg: { language: { agent: 'zh' }, trigger: { presets: ['auto-approve'] } }, classify: () => ({ kind: 'subagent' }) });
  assert.equal(changed, true);
  assert.deepEqual(presentation.contexts.map((row) => row.name), ['working-directory', 'approval:policy', STATUS_NAME, PLUGIN_DELEGATION_NAME]);
  assert.equal(presentation.contexts[2].text, statusTextOf('covered', 'zh'));
  assert.equal(presentation.contexts[3].text, delegationTextOf('zh'));
  assert.equal(presentation.contexts[3].order, 120, '替换保留宿主位置');
});

test('委派句：ask-written / uncovered 用宿主应答者状态句，英文与中文按 language.agent 取', () => {
  for (const status of ['ask-written', 'uncovered']) {
    const presentation = { contexts: baseContexts() };
    adaptPresentation(presentation, { session: child, gate: gateOf(status), cfg: { language: { agent: 'en' } }, classify: () => ({ kind: 'subagent' }) });
    assert.equal(presentation.contexts.find((row) => row.name === STATUS_NAME).text, statusTextOf(status, 'en'));
    assert.equal(presentation.contexts.find((row) => row.name === PLUGIN_DELEGATION_NAME).text, delegationTextOf('en'));
  }
});

test('委派句：同一装配幂等，不重复插入状态句或根说明', () => {
  const presentation = { contexts: baseContexts() };
  const options = { session: root, gate: gateOf(undefined), cfg: { language: { agent: 'zh' }, trigger: { presets: ['auto-approve'] } }, currentPreset: 'auto-approve', classify: () => ({ kind: 'main' }) };
  adaptPresentation(presentation, options);
  const first = presentation.contexts.length;
  adaptPresentation(presentation, options);
  assert.equal(presentation.contexts.length, first, '第二次不改条目数');
  assert.equal(presentation.contexts.filter((row) => row.name === GUIDANCE_NAME).length, 1);
  assert.equal(presentation.contexts.find((row) => row.name === GUIDANCE_NAME).text, guidanceTextOf('zh'));
});

test('委派句：mode=off 或 subagents=skip 时根侧不声称子任务由独立审查决定', () => {
  for (const cfg of [
    { mode: 'off', trigger: { presets: ['auto-approve'], subagents: 'review' } },
    { mode: 'rules', trigger: { presets: ['auto-approve'], subagents: 'skip' } },
  ]) {
    const presentation = { contexts: [] };
    const changed = adaptPresentation(presentation, {
      session: root,
      gate: gateOf(undefined),
      cfg,
      currentPreset: 'auto-approve',
      classify: () => ({ kind: 'main' }),
    });
    assert.equal(changed, false);
    assert.equal(presentation.contexts.some((row) => row.name === GUIDANCE_NAME), false);
  }
  const reviewed = { contexts: [] };
  assert.equal(adaptPresentation(reviewed, {
    session: root,
    gate: gateOf(undefined),
    cfg: { mode: 'rules', trigger: { presets: ['auto-approve'], subagents: 'review' } },
    currentPreset: 'auto-approve',
    classify: () => ({ kind: 'main' }),
  }), true);
  assert.ok(reviewed.contexts.some((row) => row.name === GUIDANCE_NAME));
});

test('委派句：未登记的子会话、未命中名单的根、没有宿主固定句时都不改写', () => {
  const unknown = { contexts: baseContexts() };
  assert.equal(adaptPresentation(unknown, { session: { id: 'other', header: { id: 'other', origin: 'subagent' } }, gate: gateOf('covered'), cfg: {}, classify: () => ({ kind: 'subagent' }) }), false);
  assert.equal(unknown.contexts[2].name, HOST_DELEGATION_NAME);
  const unlistedRoot = { contexts: [] };
  adaptPresentation(unlistedRoot, { session: root, gate: gateOf(undefined), cfg: { trigger: { presets: ['auto-approve'] } }, currentPreset: 'custom', classify: () => ({ kind: 'main' }) });
  assert.deepEqual(unlistedRoot.contexts, []);
  const noHost = { contexts: [{ name: 'approval:policy', order: 115, text: 'approval' }] };
  adaptPresentation(noHost, { session: child, gate: gateOf('covered'), cfg: {}, classify: () => ({ kind: 'subagent' }) });
  assert.equal(noHost.contexts.some((row) => row.name === PLUGIN_DELEGATION_NAME), false, '宿主没有固定句时不新增委派句');
  assert.equal(noHost.contexts.some((row) => row.name === STATUS_NAME), true, '状态句仍补');
});
