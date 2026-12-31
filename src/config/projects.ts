import fs from "node:fs";
import path from "node:path";
import { z } from "zod";

const absolute = z.string().refine(path.isAbsolute);
const profile = z.object({
  domain: z.string().min(1),
  kbFiles: z.array(absolute),
  repoPath: absolute,
  allowedDiscordChannels: z.array(z.string().regex(/^\d{17,20}$/)),
});
const manifestSchema = z.object({
  projects: z.record(z.string().regex(/^[a-z0-9-]+$/), profile)
    .refine(p => Object.keys(p).length > 0 && Object.keys(p).length <= 25),
});
export type ProjectProfile = z.infer<typeof profile> & { slug: string };
export type ProjectsManifest = { projects: Record<string, ProjectProfile> };

export function loadProjectsManifest(filePath: string): ProjectsManifest {
  const { projects } = manifestSchema.parse(JSON.parse(fs.readFileSync(filePath, "utf8")));
  return { projects: Object.fromEntries(Object.entries(projects).map(([slug, p]) => [slug, { ...p, slug }])) };
}

export function getProjectProfile({ projects }: ProjectsManifest, slug: string): ProjectProfile {
  if (!Object.hasOwn(projects, slug)) throw new Error("Unknown project slug");
  return projects[slug];
}
