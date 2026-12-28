/**
 * Windows only: JSON-RPC notification that tells the bridge to do at once what
 * Mirroir does on SIGTERM — interrupt the running tool, lift held touches and
 * exit. It must be handled while a tool is running.
 */
export const STOP_NOTIFICATION = 'notifications/iphone-ai/stop';
