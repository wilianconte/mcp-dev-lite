import { auditLogPath } from '../dist/audit.js';
import { compactAuditFiles, expiredAuditVersions } from '../dist/audit-retention.js';

const file = auditLogPath();
if (!file) throw new Error('Auditoria em arquivo desativada.');
const retain = Number(process.argv[2] ?? process.env.MCP_AUDIT_RETAIN_VERSIONS ?? 3);
console.log(JSON.stringify(await compactAuditFiles(file, expiredAuditVersions(retain), false), null, 2));
