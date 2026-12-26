const required = {
  approval: ['request', 'overrideOf'],
  permissionPresets: ['current'],
  sessions: ['get'],
  llm: ['prepareCall', 'stream', 'listProviders', 'listModels', 'resolveModelInfo'],
}

export function missingCapabilities(ctx) {
  return Object.entries(required).flatMap(([service, methods]) =>
    methods.filter(name => typeof ctx[service]?.[name] !== 'function')
      .map(name => `${service}.${name}`))
}
