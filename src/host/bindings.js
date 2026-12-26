import Schema from '@deepseek-ai/schemastery'
import { BlockAssembler, createUserMessage } from '@deepseek-ai/dsh-llm'
import { setApprovalPolicy } from '@deepseek-ai/dsh-user-approval'
import { TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { createConfigSchema } from '../config.js'

export const Config = createConfigSchema(Schema)
export { BlockAssembler, createUserMessage, setApprovalPolicy, TypertRemoteService }

// Cordis 要求通过 get 读取可选服务。每次读取时使用当前正在运行的服务。
export function hostServices(ctx) {
  return {
    on: ctx.on.bind(ctx),
    clientLanguages: new WeakMap(),
    guardNotices: new WeakMap(),
    approval: ctx.approval,
    llm: ctx.llm,
    sessions: ctx.sessions,
    get permissionPresets() { return ctx.get('permissionPresets') },
    get sandboxPolicy() { return ctx.get('sandboxPolicy') },
    get workingDirectory() { return ctx.get('workingDirectory') },
    get agents() { return ctx.get('agents') },
    get configEditor() { return ctx.get('configEditor') },
  }
}
