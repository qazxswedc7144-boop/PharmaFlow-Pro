import { configurationService } from "@/services/config/configurationService";

export class AppLockService {
  private isLocked = false;
  private passwordCredential: { salt: Uint8Array; hash: Uint8Array } | null = null;

  private async derivePasswordHash(password: string, salt: Uint8Array): Promise<Uint8Array> {
    const key = await globalThis.crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(password),
      "PBKDF2",
      false,
      ["deriveBits"]
    );
    const bits = await globalThis.crypto.subtle.deriveBits(
      { name: "PBKDF2", salt, iterations: 310_000, hash: "SHA-256" },
      key,
      256
    );
    return new Uint8Array(bits);
  }
  private lastActivityTime = Date.now();
  private settings = {
    is_enabled: false,
    lock_mode: '5m',
    isSimpleLockEnabled: false,
    lockMode: '5m',
    simplePin: '',
    username: '',
  };

  lock() {
    this.isLocked = true;
    console.log('[AppLock] System Locked');
  }

  unlock() {
    this.isLocked = false;
    this.lastActivityTime = Date.now();
    console.log('[AppLock] System Unlocked');
  }

  getStatus() { return this.isLocked; }
  getSettings() { return this.settings; }

  async restoreSettings(
    readSetting: (key: string) => Promise<unknown> = (key) => configurationService.get(key)
  ): Promise<void> {
    const [enabled, lockMode] = await Promise.all([
      readSetting("system.app_lock_enabled"),
      readSetting("system.app_lock_mode")
    ]);
    this.settings.is_enabled = enabled === true;
    if (typeof lockMode === "string" && ["instant", "1m", "5m", "15m", "30m", "1h"].includes(lockMode)) {
      this.settings.lock_mode = lockMode;
    }
  }

  
  updateActivity() { 
    this.lastActivityTime = Date.now();
    console.log('[AppLock] Activity updated: ', this.lastActivityTime); 
  }
  
  getLastActivityTime() {
    return this.lastActivityTime;
  }

  hasUnlockCredential(): boolean {
    const passwordReady = Boolean(
      this.passwordCredential &&
      this.passwordCredential.salt.length > 0 &&
      this.passwordCredential.hash.length > 0
    );
    const simplePinReady =
      this.settings.isSimpleLockEnabled &&
      typeof this.settings.simplePin === 'string' &&
      this.settings.simplePin.trim().length > 0;
    return passwordReady || simplePinReady;
  }

  getStartupLockAction(lockOnStartup: boolean): 'none' | 'lock' | 'reauthenticate' {
    if (!this.settings.is_enabled || !lockOnStartup) return 'none';
    return this.hasUnlockCredential() ? 'lock' : 'reauthenticate';
  }

  shouldLock() {
    if (!this.settings.is_enabled || !this.hasUnlockCredential()) return false;
    const mode = this.settings.lock_mode || '5m';
    if (mode === 'instant') return false;
    
    let minutes = 5;
    if (mode === '1m') minutes = 1;
    else if (mode === '5m') minutes = 5;
    else if (mode === '15m') minutes = 15;
    else if (mode === '30m') minutes = 30;
    else if (mode === '1h') minutes = 60;
    
    const elapsed = Date.now() - this.lastActivityTime;
    return elapsed > minutes * 60 * 1000; 
  }

  isSimpleLockEnabled() { return this.settings.isSimpleLockEnabled; }
  verifySimplePin(pin: string) { return this.settings.isSimpleLockEnabled && Boolean(this.settings.simplePin) && pin === this.settings.simplePin; }
  async setPasswordCredential(password: string): Promise<boolean> {
    if (typeof password !== "string" || password.length === 0 || !globalThis.crypto?.subtle) {
      this.passwordCredential = null;
      return false;
    }
    try {
      const salt = globalThis.crypto.getRandomValues(new Uint8Array(16));
      const hash = await this.derivePasswordHash(password, salt);
      this.passwordCredential = { salt, hash };
      return true;
    } catch {
      this.passwordCredential = null;
      return false;
    }
  }

  clearPasswordCredential() {
    this.passwordCredential = null;
  }

  async verifyPassword(password: string): Promise<boolean> {
    const credential = this.passwordCredential;
    if (!credential || typeof password !== "string" || password.length === 0 || !globalThis.crypto?.subtle) {
      return false;
    }
    try {
      const candidate = await this.derivePasswordHash(password, credential.salt);
      if (candidate.length !== credential.hash.length) return false;
      let difference = 0;
      for (let index = 0; index < candidate.length; index += 1) {
        difference |= candidate[index]! ^ credential.hash[index]!;
      }
      return difference === 0;
    } catch {
      return false;
    }
  }
  setSimpleLockEnabled(val: boolean) { this.settings.isSimpleLockEnabled = val; }
  setSimplePin(pin: string) { this.settings.simplePin = pin; }
  async enableSecurity(username?: string, password?: string, mode?: string): Promise<boolean> {
    const selectedMode = mode || '5m';
    try {
      await configurationService.set("system.app_lock_enabled", true);
      await configurationService.set("system.app_lock_mode", selectedMode);
    } catch (error) {
      this.settings.is_enabled = false;
      this.clearPasswordCredential();
      console.error("[AppLock] Failed to persist startup settings:", error);
      return false;
    }
    this.settings.is_enabled = true;
    this.settings.username = username || '';
    this.settings.lock_mode = selectedMode;
    if (typeof password === "string" && password.length > 0) {
      return this.setPasswordCredential(password);
    }
    this.clearPasswordCredential();
    return false;
  }
}

export const appLockService = new AppLockService();
