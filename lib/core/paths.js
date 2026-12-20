/**
 * 运行数据目录与状态文件位置（design §8.5、§11.5）：都相对 `$DSH_HOME`。
 * 文件系统子集以注入为默认；测试用内存实现替换。
 * @module dsh-approve-for-me/core/paths
 */
import nodeFs from 'node:fs';
import { join } from 'node:path';
import { DATA_DIR_NAME, INSTALL_STATE_FILE, REVIEWS_DIR_NAME } from './constants.js';

/** 运行数据目录（design §8.5）。 */
export const dataDirOf = (dshHome) => join(dshHome, DATA_DIR_NAME);
/** 插件状态文件路径（H4 身份记录；旧迁移条目原样保留）。 */
export const installStatePathOf = (dshHome) => join(dataDirOf(dshHome), INSTALL_STATE_FILE);
/** 审查记录目录路径。 */
export const reviewsDirOf = (dshHome) => join(dataDirOf(dshHome), REVIEWS_DIR_NAME);
/** 问答来源资格持久索引目录（design §3.6；只在插件私有数据区，且只存来源关联与校验值）。 */
export const questionSourceIndexDirOf = (dshHome) => join(dataDirOf(dshHome), 'question-sources');
/** 问答来源保护材料目录（与索引分离；含随机生成材料）。 */
export const questionSourceKeyDirOf = (dshHome) => join(dataDirOf(dshHome), 'question-source-protection');
/** 问答来源索引与保护材料的文件位置。 */
export const questionSourcePathsOf = (dshHome) => ({
  dir: questionSourceIndexDirOf(dshHome),
  keyDir: questionSourceKeyDirOf(dshHome),
  indexFile: join(questionSourceIndexDirOf(dshHome), 'entries.jsonl'),
  keyFile: join(questionSourceKeyDirOf(dshHome), 'protection.key'),
});

/** 默认文件系统子集（`node:fs` 的同步接口）；测试可注入内存实现。 */
export const defaultFs = {
  existsSync: nodeFs.existsSync,
  readFileSync: nodeFs.readFileSync,
  mkdirSync: nodeFs.mkdirSync,
  writeFileSync: nodeFs.writeFileSync,
  appendFileSync: nodeFs.appendFileSync,
  renameSync: nodeFs.renameSync,
  readdirSync: nodeFs.readdirSync,
};
