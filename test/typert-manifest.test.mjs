/**
 * TYPERT 清单一致性测试（W7 RPC 面）。
 *
 * 0.3.0 线只保留 11 个当前端点；迁移读取/接受 2 个端点随迁移状态机退役（design §10、§12.2）。
 * 判据单源：`lib/bridge.js` 的 RPC 清单与 `tools/typert-contract.mjs`。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { TYPERT } from '../typert.host.js';
import { RETIRED_RPC_METHODS, RPC_METHODS } from '../lib/bridge.js';
import { checkCodec, checkInvocation } from '../tools/typert-contract.mjs';

test('TYPERT 清单：顶层形状合规', () => {
  assert.equal(TYPERT.package, 'dsh-approve-for-me');
  assert.equal(TYPERT.face, 'host');
  assert.ok(Array.isArray(TYPERT.schemas) && TYPERT.schemas.length > 0);
  assert.ok(Array.isArray(TYPERT.invocations) && TYPERT.invocations.length > 0);
  assert.equal(TYPERT.model.services.length, 1);
});

test('TYPERT 清单：端点恰为 bridge 的 11 个当前 RPC，迁移端点与退役 RPC 都不出现', () => {
  const methods = TYPERT.invocations.map((item) => item.method);
  assert.deepEqual(methods, [...RPC_METHODS]);
  const memberNames = TYPERT.model.services[0].members.map((member) => member.name);
  assert.deepEqual(memberNames, [...RPC_METHODS], '服务模型成员与清单同步');
  for (const retired of RETIRED_RPC_METHODS) {
    assert.ok(!methods.includes(retired), `退役 RPC ${retired} 不得再暴露`);
    assert.ok(!memberNames.includes(retired), `服务模型成员不得残留 ${retired}`);
  }
});

test('TYPERT 清单：每条 invocation 满足 strict codec／invocation 契约', () => {
  const failures = {};
  for (const invocation of TYPERT.invocations) {
    const found = checkInvocation(invocation);
    if (Object.keys(found).length > 0) failures[invocation.id ?? '<无 id>'] = found;
  }
  assert.deepEqual(failures, {}, `以下端点不合规：${JSON.stringify(failures, null, 2)}`);
  for (const schema of TYPERT.schemas) {
    assert.equal(typeof schema.name, 'string');
    assert.ok(schema.name.length > 0);
    assert.deepEqual(checkCodec({ mode: 'strict', typeSymbol: `x#${schema.name}`, create: schema.create }), []);
  }
});

test('TYPERT 清单：id 唯一且与 service/namespace/method 自洽', () => {
  const ids = TYPERT.invocations.map((item) => item.id);
  assert.equal(new Set(ids).size, ids.length, 'id 必须唯一');
  for (const item of TYPERT.invocations) {
    assert.equal(item.id, `dsh-approve-for-me#${item.namespace}/${item.method}`);
    assert.equal(item.service, item.namespace);
  }
});
