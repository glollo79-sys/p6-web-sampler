const DB_NAME = 'P6WebSamplerDB';
const DB_VERSION = 1;
const STORE_NAME = 'samplerState';
const STATE_KEY = 'currentProject';

class StorageManager {
  constructor() {
    this.db = null;
  }

  async init() {
    if (!('indexedDB' in window)) return null;

    return new Promise((resolve) => {
      const request = indexedDB.open(DB_NAME, DB_VERSION);

      request.onupgradeneeded = (event) => {
        const db = event.target.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME);
        }
      };

      request.onsuccess = (event) => {
        this.db = event.target.result;
        resolve(this.db);
      };

      request.onerror = () => {
        console.warn('IndexedDB non disponibile, uso solo memoria sessione.');
        resolve(null);
      };
    });
  }

  async saveState(serializableState) {
    if (!this.db) return false;

    return new Promise((resolve) => {
      try {
        const tx = this.db.transaction(STORE_NAME, 'readwrite');
        const store = tx.objectStore(STORE_NAME);
        const req = store.put(serializableState, STATE_KEY);

        req.onsuccess = () => resolve(true);
        req.onerror = () => resolve(false);
      } catch (err) {
        console.warn('Errore salvataggio IndexedDB:', err);
        resolve(false);
      }
    });
  }

  async loadState() {
    if (!this.db) return null;

    return new Promise((resolve) => {
      try {
        const tx = this.db.transaction(STORE_NAME, 'readonly');
        const store = tx.objectStore(STORE_NAME);
        const req = store.get(STATE_KEY);

        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => resolve(null);
      } catch (err) {
        console.warn('Errore lettura IndexedDB:', err);
        resolve(null);
      }
    });
  }
}

export const storage = new StorageManager();
