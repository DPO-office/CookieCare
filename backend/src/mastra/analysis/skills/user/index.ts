import { pool } from "../../../../config/database.js";
import { seedDefaultSkills } from "./defaults.js";
import { SkillService } from "./service.js";
import { PostgresSkillStore } from "./store.js";

export * from "./types.js";
export { SkillService, SkillAccessError, SkillStateError } from "./service.js";
export type { SkillActor } from "./service.js";
export { expandUploadedSkillFiles, SkillPackageError } from "./parse.js";

let ready: Promise<SkillService> | null = null;

/** The app's skill service: tables created and shipped default skills seeded once per process. */
export function skillService(): Promise<SkillService> {
  ready ??= (async () => {
    const store = new PostgresSkillStore(pool);
    await store.migrate();
    const service = new SkillService(store);
    try { await seedDefaultSkills(service, store); }
    catch (error) { console.error("[skills] default skills could not be seeded:", error); }
    return service;
  })().catch(error => { ready = null; throw error; });
  return ready;
}
