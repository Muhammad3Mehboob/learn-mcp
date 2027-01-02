import type { UserStateStorage } from "../../src/user-state";
import { UserStateCore } from "../../src/user-state";

// In-memory storage matching the Durable Object storage methods UserStateCore
// uses. Tests can pass it through a UserStateCore as the McpDeps.userState fake,
// and inspect the stored draft/rate keys or alarms when needed.
export function createMemoryUserState(options: { now?: () => number } = {}) {
  const store = new Map<string, unknown>();
  const alarms: Array<number | null> = [];
  let alarm: number | null = null;

  const storage: UserStateStorage = {
    async get<T>(key: string): Promise<T | undefined> {
      return store.get(key) as T | undefined;
    },
    async put<T>(key: string, value: T): Promise<void> {
      store.set(key, value);
    },
    async delete(key: string): Promise<boolean> {
      return store.delete(key);
    },
    async setAlarm(scheduledTime: number): Promise<void> {
      alarm = scheduledTime;
      alarms.push(scheduledTime);
    },
    async getAlarm(): Promise<number | null> {
      return alarm;
    },
  };

  const core = new UserStateCore(storage, options.now);
  return { userState: core, core, storage, store, alarms };
}
