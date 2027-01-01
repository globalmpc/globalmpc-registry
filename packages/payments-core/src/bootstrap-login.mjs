import { pipeline } from 'node:stream/promises'
import { createHash, createHmac, pbkdf2Sync, randomBytes } from 'node:crypto'

function passwordVerifier(password) {
  if (![...password].every(character => character >= ' ' && character <= '~')) {
    throw Error('Payments runtime password must be printable ASCII')
  }
  const salt = randomBytes(16)
  const iterations = 4096
  const salted = pbkdf2Sync(password, salt, iterations, 32, 'sha256')
  const clientKey = createHmac('sha256', salted).update('Client Key').digest()
  const storedKey = createHash('sha256').update(clientKey).digest('base64')
  const serverKey = createHmac('sha256', salted).update('Server Key').digest('base64')
  return 'SCRAM-SHA-256$' + iterations + ':' + salt.toString('base64') + '$' + storedKey + ':' + serverKey
}

const auditClasses = new Set(['none','all','role','read','write','function','ddl','misc','misc_set'])

export function allowsLoginBootstrap(classes) {
  if (!classes) return true
  // pgAudit adds and subtracts class bits from left to right.
  let logsRole = false
  for (const item of classes.toLowerCase().split(',')) {
    const token = item.trim()
    const subtract = token.startsWith('-')
    const name = subtract ? token.slice(1) : token
    if (!auditClasses.has(name)) return false
    if (name === 'all' || name === 'role') logsRole = !subtract
  }
  return !logsRole
}

export async function createLogin(tx,login,password) {
  // Nested CREATE ROLE contains the verifier. Reject audit classes that can
  // record that command, without changing the administrator's logging policy.
  const [audit]=await tx`select current_setting('pgaudit.log',true) as classes`
  if (!allowsLoginBootstrap(audit.classes)) {
    throw Error('payments_verifier_logging_enabled')
  }

  // Binary COPY keeps the verifier out of statements, bind parameters and
  // text COPY error context. The temporary row exists only on this connection.
  await tx`create temporary table payments_bootstrap (login text, verifier text) on commit drop`
  const row=loginCopyRow(login,passwordVerifier(password))
  const stream=await tx`copy pg_temp.payments_bootstrap from stdin (format binary)`.writable()
  await pipeline([row],stream)
  await tx`do $bootstrap$
    declare entry record;
    begin
      select * into strict entry from pg_temp.payments_bootstrap;
      execute pg_catalog.format('create role %I login noinherit password %L', entry.login, entry.verifier);
    exception when query_canceled or assert_failure or others then
      -- Do not propagate the dynamic statement in the server error context.
      raise exception 'Payments login creation failed' using errcode = sqlstate;
    end $bootstrap$`
  await tx`drop table pg_temp.payments_bootstrap`
}

function loginCopyRow(login,verifier) {
  // PostgreSQL binary COPY signature, zero flags and extension, two text fields.
  const header=Buffer.alloc(21)
  header.write('PGCOPY\n\xff\r\n\0','latin1')
  header.writeInt16BE(2,19)
  const fields=[login,verifier].map(value=>{
    const bytes=Buffer.from(value)
    const length=Buffer.alloc(4)
    length.writeInt32BE(bytes.length)
    return Buffer.concat([length,bytes])
  })
  return Buffer.concat([header,...fields,Buffer.from([0xff,0xff])])
}
