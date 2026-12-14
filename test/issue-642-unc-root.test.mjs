// ISS-642：UNC 共享根本身带不带尾随分隔符是同一个根（design §4.3、§6.1）。
// 两种写法都要进入共享路径判定：关闭态按网络路径拒绝、开启态照常读取，不能落成“设备命名空间不支持”；
// 共享根作为工作目录时（两种写法），相对路径归一到同一个带尾随分隔符的绝对路径。
// 断言按 pathClass／稳定码与交给宿主的绝对路径，不依赖真实网络。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createFsTools } from '../lib/core/fs-tools.js';

const TREE = {
  '\\\\srv\\share\\': ['f', 'w', 'a', 'b', 'x'],
  '\\\\srv\\share\\w': ['a.txt'],
};

const normKey = (value) => {
  const key = String(value).replace(/\//gu, '\\').replace(/\\+$/u, '');
  return (key.length === 0 ? '\\' : key).toLowerCase();
};

const dirEntries = async (dir) => {
  const key = Object.keys(TREE).find((name) => normKey(name) === normKey(dir));
  if (key === undefined) throw Object.assign(new Error('ENOENT: no such file or directory'), { code: 'ENOENT' });
  return TREE[key].map((name) => ({
    name,
    isSymbolicLink: () => false,
    isDirectory: () => name === 'w',
    isFile: () => name !== 'w',
  }));
};

/** 登记交给宿主的绝对路径；只合成共享根下的小树。 */
function recordingFs(calls) {
  const isFile = (value) => /\\[a-z0-9.]+$/iu.test(String(value)) && !String(value).toLowerCase().endsWith('\\w');
  return {
    resolve: async (value) => {
      calls.push(String(value));
      return { targetKey: String(value), displayPath: String(value) };
    },
    stat: async (target) => ({ type: isFile(target.targetKey) ? 'file' : 'directory', size: 3 }),
    readText: async () => 'content\n',
    listDir: async (target) => {
      const list = await dirEntries(target.displayPath);
      return list.map((item) => ({ name: item.name, type: item.isDirectory() ? 'directory' : 'file', target: { displayPath: `${String(target.displayPath).replace(/\\+$/u, '')}\\${item.name}` } }));
    },
    processPath: (target) => target?.displayPath,
  };
}

const driveTypes = { lookup: async () => ({ class: 'network', source: 'cache' }), state: {} };

const makeTools = ({ shareReads, cwd }) => {
  const calls = [];
  const tools = createFsTools({
    fs: recordingFs(calls),
    platform: 'win32',
    cwd: { known: true, path: cwd },
    driveTypes,
    dirEntries,
    shareReads,
  });
  return { tools, calls };
};

test('ISS-642：UNC 共享根两种写法在两种设置下同一分类，不落成设备不支持；作为工作目录时相对路径照常归一', async () => {
  for (const shareReads of [false, true]) {
    for (const root of ['\\\\srv\\share', '\\\\srv\\share\\', '\\\\?\\UNC\\srv\\share', '\\\\?\\UNC\\srv\\share\\']) {
      const { tools, calls } = makeTools({ shareReads, cwd: 'C:\\w' });
      const listed = await tools.execute('list_dir', { path: root });
      if (!shareReads) {
        assert.equal(listed.code, 'PATH_NETWORK_UNSUPPORTED', `${root}：关闭态按网络路径拒绝，不是设备不支持`);
        assert.equal(calls.length, 0, `${root}：关闭态不交给宿主`);
        continue;
      }
      assert.equal(listed.status, 'ok', `${root}：开启态可列共享根`);
      assert.deepEqual(listed.entries.map((entry) => entry.name), ['a', 'b', 'f', 'w', 'x']);
      assert.equal(normKey(listed.path), normKey('\\\\srv\\share'), `${root}：交回共享根的规范写法`);
      assert.equal(normKey(calls[0]), normKey('\\\\srv\\share'), `${root}：交给宿主的是同一共享根`);
    }
    for (const cwd of ['\\\\srv\\share', '\\\\srv\\share\\']) {
      const { tools, calls } = makeTools({ shareReads, cwd });
      const read = await tools.execute('read_file', { path: 'f' });
      if (!shareReads) {
        assert.equal(read.code, 'CWD_PATH_UNSUPPORTED', `${cwd}：关闭态相对路径按工作目录不支持拒绝`);
        assert.equal(calls.length, 0);
        continue;
      }
      assert.equal(read.status, 'ok', `${cwd}：开启态相对路径可读`);
      assert.equal(read.content, 'content\n');
      assert.equal(normKey(read.path), normKey('\\\\srv\\share\\f'), `${cwd}：相对路径归一到共享根下`);
      assert.equal(calls[0], '\\\\srv\\share\\f', `${cwd}：交给宿主的是带尾随分隔符根的同一绝对路径`);
    }
  }
});
