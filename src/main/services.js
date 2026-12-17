'use strict';
/**
 * Core: crea y conecta todos los módulos de NINO (sin depender de las ventanas).
 * Se puede usar desde Electron (main.js) y desde las pruebas (con dependencias simuladas).
 */
const fs = require('node:fs');
const path = require('node:path');
const { Logger } = require('./core/logger');
const { Settings } = require('./core/settings');
const { SecretStore, loadConfigEnv } = require('./core/secrets');
const { KeyStore } = require('./ai/keystore');
const { KeyPool } = require('./ai/keypool');
const { MemoryEngine } = require('./memory/memory');
const { EmotionEngine } = require('./personality/emotions');
const { LinePicker } = require('./personality/persona');
const { PROVIDERS } = require('./ai/config');
const { ProviderRegistry } = require('./ai/registry');
const { GroqProvider } = require('./ai/groq');
const { Agent } = require('./ai/agent');
const { PathGuard } = require('./tools/pathguard');
const { ApprovalQueue, PermissionManager } = require('./tools/permissions');
const { AutoMode } = require('./tools/automode');
const { ToolManager } = require('./tools/registry');
const { ProcessManager, resolveLoginPath } = require('./tools/process-manager');
const { BrowserManager } = require('./tools/browser-manager');
const { registerFileTools, BackupStore } = require('./tools/file-tools');
const { registerTerminalTools } = require('./tools/terminal-tools');
const { registerCodeTools } = require('./tools/code-tools');
const { registerBrowserTools } = require('./tools/browser-tools');
const { registerMemoryTools } = require('./tools/memory-tools');
const { VoiceEngine } = require('./voice/voice');
const { SkinLoader } = require('./pet/skins');
const { PetBehavior } = require('./pet/behavior');
const { Autonomy } = require('./pet/autonomy');
const { registerOrganizerTools } = require('./tools/organizer');
const { ConnectorStore } = require('./connectors/store');
const { GitHubClient } = require('./connectors/github');
const { EmailClient } = require('./connectors/email');
const { WakeWord } = require('./voice/wake');
const { DiscordClient } = require('./connectors/discord');
const { DiscordRemote } = require('./connectors/discord-remote');
const { CalendarClient } = require('./connectors/calendar');
const { SocialClient } = require('./connectors/social');
const { registerConnectorTools } = require('./connectors/tools');
const { AutomationStore } = require('./automation/store');
const { AutomationService } = require('./automation/service');
const { registerAutomationTools } = require('./automation/tools');
const { SecretaryStore } = require('./secretary/store');
const { Secretary } = require('./secretary/secretary');
const { createTranslator } = require('./translator');

/**
 * @param {object} o
 * @param {string} o.dataDir carpeta de datos de Nino (en macOS: ~/Library/Application Support/NINO)
 * @param {string} o.appRoot raíz de la app (para skins integrados y config.env de desarrollo)
 * @param {boolean} o.isPackaged
 * @param {{isAvailable:Function,encrypt:Function,decrypt:Function}} o.safeStorage
 * @param {(p:string)=>Promise<void>} o.trashItem
 * @param {(url:string)=>Promise<void>} o.openExternal
 * @param {NodeJS.ProcessEnv} [o.env]
 */
function createServices({ dataDir, appRoot, isPackaged, safeStorage, trashItem, openExternal, env = process.env, platform = process.platform }) {
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const logger = new Logger({ file: path.join(dataDir, 'nino.log') });
  const settings = new Settings({ file: path.join(dataDir, 'settings.json') });
  const secrets = new SecretStore({ file: path.join(dataDir, 'secrets.json'), backend: safeStorage });
  const memory = new MemoryEngine({ file: path.join(dataDir, 'nino.db') });
  try { fs.chmodSync(path.join(dataDir, 'nino.db'), 0o600); } catch { /* sin archivo aún */ }

  // config.env solo para desarrollo (nunca versionado). Se busca junto al proyecto y en la carpeta de datos.
  const devEnv = { ...loadConfigEnv(path.join(appRoot, 'config.env')), ...loadConfigEnv(path.join(dataDir, 'config.env')) };
  // Varias API Keys: se guardan cifradas y se reparten (ver ai/keypool.js).
  const keyStore = new KeyStore({ secrets, envKey: devEnv[PROVIDERS.groq.envVar] || null });
  const keyPool = new KeyPool({ list: () => keyStore.list() });
  const getApiKey = (providerId) => (providerId === 'groq' ? keyStore.list()[0]?.key || null : null);

  // La URL base solo se puede cambiar en desarrollo (para pruebas): así nunca se envía la clave a otro servidor.
  const devBaseUrl = !isPackaged && env.NINO_GROQ_BASE_URL ? env.NINO_GROQ_BASE_URL : undefined;
  const registry = new ProviderRegistry();
  registry.register('groq', () => new GroqProvider({ pool: keyPool, baseUrl: devBaseUrl }));

  const emotions = EmotionEngine.restore(memory.getPref('emotions', null));
  const lines = new LinePicker();

  const guard = new PathGuard({ getRoots: () => settings.get().tools.folders, denyPaths: [dataDir] });
  const approvals = new ApprovalQueue();
  const auto = new AutoMode({ settings, logger });
  const permissions = new PermissionManager({ settings, approvals, guard, auto });
  const tools = new ToolManager({ permissions, memory, settings, logger });

  let loginPath = env.PATH || '';
  const procs = new ProcessManager({ getPath: () => loginPath, logger });
  procs.getPath = () => loginPath;
  const pathReady = resolveLoginPath().then((p) => { loginPath = p; }).catch(() => {});

  const backups = new BackupStore({ dir: path.join(dataDir, 'backups') });
  const browser = new BrowserManager({ profileDir: path.join(dataDir, 'browser-profile'), logger });

  registerFileTools(tools, { guard, permissions, backups, trashItem });
  registerCodeTools(tools, { guard, procs });
  registerTerminalTools(tools, { guard, procs, settings });
  registerBrowserTools(tools, { browser, openExternal });
  registerOrganizerTools(tools, { guard, settings, journalFile: path.join(dataDir, 'organize-journal.jsonl') });

  // Cuentas conectadas + secretario. En desarrollo se pueden apuntar a servidores de prueba (nunca empaquetado).
  const dev = !isPackaged;
  const connectors = new ConnectorStore({ secrets, devEnv });
  const github = new GitHubClient({ getConfig: () => connectors.get('github'), baseUrl: dev && env.NINO_GITHUB_BASE_URL ? env.NINO_GITHUB_BASE_URL : undefined });
  const email = new EmailClient({ getConfig: () => connectors.get('email') });
  const calendar = new CalendarClient({ getConfig: () => connectors.get('calendar'), allowHttp: dev });
  const social = new SocialClient({ getConfig: (id) => connectors.get(id), allowHttp: dev, blueskyService: dev && env.NINO_BLUESKY_SERVICE ? env.NINO_BLUESKY_SERVICE : undefined });
  const secretaryStore = new SecretaryStore({ file: path.join(dataDir, 'secretary.json') });
  registerConnectorTools(tools, { store: connectors, github, email, calendar, social, secretary: secretaryStore, settings });
  const secretary = new Secretary({ settings, store: secretaryStore, connectors, github, email, calendar, social, tools, auto, logger });
  registerMemoryTools(tools, { memory, settings, onLearned: () => emotions.apply('learned') });

  const voice = new VoiceEngine({ settings, logger, platform });
  const sessionInfo = memory.startSession();
  const agent = new Agent({ registry, settings, memory, emotions, tools, logger, getSessionInfo: () => sessionInfo });
  agent.getWorkContext = () => ({
    accounts: connectors.connectedNames().map((n) => ({ github: 'GitHub', email: 'correo', calendar: 'calendario', bluesky: 'Bluesky', mastodon: 'Mastodon', discord: 'Discord' }[n])),
    auto: auto.active(),
    organizerPrefs: settings.get().organizer.preferences.replace(/[«»\n\r]+/g, ' ').trim(),
  });
  const behavior = new PetBehavior({ getSettings: () => settings.get(), emotions });
  const skins = new SkinLoader({ dirs: [path.join(appRoot, 'skins'), path.join(dataDir, 'skins')] });

  const translator = createTranslator({ agent, settings, logger });
  const automationStore = new AutomationStore({ dir: dataDir });
  const automation = new AutomationService({ store: automationStore, agent, settings, logger });
  registerAutomationTools(tools, { store: automationStore, service: automation, settings });
  const discordClient = new DiscordClient({
    getConfig: () => connectors.get('discord'),
    logger,
    apiBase: dev && env.NINO_DISCORD_API_BASE ? env.NINO_DISCORD_API_BASE : undefined,
    gatewayUrl: dev && env.NINO_DISCORD_GATEWAY ? env.NINO_DISCORD_GATEWAY : undefined,
  });
  const discord = new DiscordRemote({ client: discordClient, connectors, settings, agent, approvals, secretaryStore, automation, automationStore, auto, email, logger });
  const wake = new WakeWord({
    file: path.join(dataDir, 'wake-templates.json'),
    settings,
    voice,
    agent,
    logger,
    getName: () => settings.get().pet.name || 'Nino',
    transcribe: async (buf, { prompt }) => {
      const s = settings.get().ai;
      try {
        const r = await registry.get(s.provider || 'groq').transcribe({ data: buf, filename: 'nino.wav', mimeType: 'audio/wav', model: s.sttModel, language: s.sttLanguage || undefined, prompt });
        return { ok: true, text: r.text };
      } catch (e) { return { ok: false, error: e.userMessage || e.message }; }
    },
  });
  return { wake, discord, discordClient, automation, automationStore, translator, dataDir, appRoot, logger, settings, secrets, memory, emotions, lines, registry, guard, approvals, permissions, auto, tools, connectors, github, email, calendar, social, secretaryStore, secretary, procs, pathReady, backups, browser, voice, agent, behavior, skins, sessionInfo, getApiKey, keyStore, keyPool, devEnv, isPackaged, Autonomy };
}

module.exports = { createServices };
