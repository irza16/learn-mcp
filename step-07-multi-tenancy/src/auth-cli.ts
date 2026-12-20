import { DatabaseSync } from "node:sqlite";
import { createAuth } from "./auth-config";

export const auth = createAuth(new DatabaseSync(":memory:"), process.env.BETTER_AUTH_SECRET);
