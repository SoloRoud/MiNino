'use strict';
const { PROVIDERS } = require('./config');
const { GroqProvider } = require('./groq');

/** Registro de proveedores de IA. La app solo habla con la interfaz, nunca con Groq directamente. */
class ProviderRegistry {
  constructor() {
    this.factories = new Map();
    this.instances = new Map();
  }

  register(id, factory) {
    this.factories.set(id, factory);
    this.instances.delete(id);
  }

  get(id) {
    if (!this.instances.has(id)) {
      const f = this.factories.get(id);
      if (!f) throw new Error(`Proveedor de IA desconocido: ${id}`);
      this.instances.set(id, f());
    }
    return this.instances.get(id);
  }

  list() {
    return [...this.factories.keys()].map((id) => ({ id, label: PROVIDERS[id]?.label || id }));
  }
}

function createDefaultRegistry({ getApiKey, fetchImpl } = {}) {
  const reg = new ProviderRegistry();
  reg.register('groq', () => new GroqProvider({ getApiKey: () => getApiKey('groq'), fetchImpl }));
  return reg;
}

module.exports = { ProviderRegistry, createDefaultRegistry };
