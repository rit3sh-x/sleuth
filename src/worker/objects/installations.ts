import { exports } from "cloudflare:workers";

export const installations = (accountIds: number[]) =>
    accountIds.map((id) => exports.Installation.getByName(String(id)));
