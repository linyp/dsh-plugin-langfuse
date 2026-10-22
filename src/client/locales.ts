export const en = {
  title: 'Langfuse', intro: 'Choose where conversation traces and feedback are sent.',
  address: 'Langfuse base URL', publicKey: 'Public Key', secretKey: 'Secret Key', mode: 'Collection mode',
  disabled: 'Disabled', feedback: 'Feedback only', full: 'Full tracing',
  modeHint: 'Full tracing can include conversation and tool content. Feedback only uploads the selected feedback and its related context.',
  configured: 'Configured', missing: 'Not configured', retain: 'Leave blank to keep the saved key. To replace credentials, enter both keys.',
  environment: 'Provided by the launch environment or .env. Edit that source and restart Harness.',
  deployment: 'Managed by deployment configuration. Edit the Cordis configuration to change it.',
  save: 'Save', saved: 'Saved.', restart: 'Restart Harness to apply the saved connection. The current session keeps its running configuration.',
  restartStopped: 'Collection has stopped. Restart Harness before using a newly saved connection.',
  test: 'Test connection', testHint: 'Checks project authentication only; does not save settings or upload a trace.',
  authenticated: 'Project authentication succeeded', clear: 'Stop collection and clear saved keys', cleared: 'Collection stopped and saved keys cleared. Restart Harness before enabling another connection.',
  refresh: 'Refresh status', loading: 'Loading…', unavailable: 'Configuration is unavailable. Refresh to retry.',
  runtime: 'Current process', target: 'Destination', delivery: 'Delivery status',
  traces: 'Trace batches: successful / failed', scores: 'Scores: delivered / failed / queued', noUpload: 'No successful upload recorded yet.',
  readonly: 'This profile does not provide writable settings and credential storage.',
  failure: 'The operation failed. Refresh the status and retry.',
  invalidUrl: 'Enter an HTTP(S) base URL without an API suffix, credentials, query, or fragment.',
  invalidMode: 'The environment specifies an unsupported collection mode.',
  missingKey: 'Both a Public Key and a Secret Key are required.', conflict: 'The configuration changed elsewhere. Refresh before saving.',
  authFailed: 'Authentication failed. Check the key pair and the Langfuse region.',
  network: 'The server could not be reached. Check the address and network.', timeout: 'The connection test timed out.',
  unsupported: 'This server does not provide the projects API at that address.', invalidResponse: 'The server returned an unexpected response.',
  cleanup: 'Settings were not saved. An unused credential record could not be removed; refresh before retrying.',
  sourceForm: 'Saved in this profile', sourceDefault: 'Default', stopped: 'Stopped', stateStarting: 'Waiting for uploads',
  stateHealthy: 'Healthy', stateDegraded: 'Upload failures', stateDisabled: 'Disabled', stateStopped: 'Stopped',
} as const
export type LocaleKey = keyof typeof en
export const zh: Record<LocaleKey, string> = {
  title: 'Langfuse', intro: '配置对话追踪与反馈数据的发送目标。',
  address: 'Langfuse 基础地址', publicKey: 'Public Key', secretKey: 'Secret Key', mode: '采集模式',
  disabled: '关闭', feedback: '仅反馈', full: '完整追踪',
  modeHint: '完整追踪可能包含对话与工具内容；仅反馈模式上传选中反馈及其相关上下文。',
  configured: '已配置', missing: '未配置', retain: '留空保留已保存的密钥；更换时请同时填写 Public Key 和 Secret Key。',
  environment: '来自启动环境或 .env，请修改原配置并重启 Harness。',
  deployment: '由部署配置管理，请修改 Cordis 配置。',
  save: '保存', saved: '已保存。', restart: '请重启 Harness 使已保存的连接生效；当前会话继续使用本次运行配置。',
  restartStopped: '采集已停止。重新保存连接后，需要重启 Harness 才会生效。',
  test: '测试连接', testHint: '只校验项目鉴权，不保存配置，也不上传测试 Trace。',
  authenticated: '项目鉴权成功', clear: '停止采集并清除已保存密钥', cleared: '采集已停止，已保存密钥已清除。启用其他连接前请重启 Harness。',
  refresh: '刷新状态', loading: '正在读取配置…', unavailable: '暂时无法读取配置，请刷新重试。',
  runtime: '本次运行配置', target: '发送目标', delivery: '投递状态',
  traces: 'Trace 批次：成功 / 失败', scores: 'Score：已发送 / 失败 / 排队', noUpload: '当前还没有成功上传的记录。',
  readonly: '当前 profile 未提供可写的设置与凭据存储。',
  failure: '操作失败，请刷新状态后重试。',
  invalidUrl: '请输入 HTTP(S) 基础地址，不要包含 API 后缀、账号密码、查询参数或片段。',
  invalidMode: '环境配置指定了不支持的采集模式。',
  missingKey: '请同时提供 Public Key 和 Secret Key。', conflict: '配置已被其他操作修改，请刷新后再保存。',
  authFailed: '鉴权失败，请检查密钥配对及 Langfuse 区域。',
  network: '无法连接服务器，请检查地址与网络。', timeout: '连接测试超时。',
  unsupported: '该地址未提供项目查询 API。', invalidResponse: '服务器返回了无法识别的响应。',
  cleanup: '配置未保存，且未能清理一条未使用的凭据记录，请刷新后再操作。',
  sourceForm: '保存在当前 profile', sourceDefault: '默认值', stopped: '已停止', stateStarting: '等待上传',
  stateHealthy: '正常', stateDegraded: '上传失败', stateDisabled: '已关闭', stateStopped: '已停止',
}

export function errorKey(code: string): LocaleKey {
  if (code === 'invalid-url') return 'invalidUrl'
  if (code === 'invalid-mode') return 'invalidMode'
  if (['credential-pair-required', 'credentials-required', 'missing-public-key', 'missing-secret-key', 'credential-unavailable'].includes(code)) return 'missingKey'
  if (code === 'configuration-conflict' || code === 'save-failed-refresh') return 'conflict'
  if (code === 'environment-owned') return 'environment'
  if (code === 'configuration-read-only') return 'readonly'
  if (code === 'save-failed-cleanup-required') return 'cleanup'
  if (code === 'authentication-failed') return 'authFailed'
  if (code === 'timeout') return 'timeout'
  if (code === 'network-error') return 'network'
  if (code === 'unsupported-endpoint') return 'unsupported'
  if (code === 'invalid-response') return 'invalidResponse'
  return 'failure'
}
