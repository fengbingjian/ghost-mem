import { openDB, transaction } from '../src/db.js'
import { propose } from '../src/memory.js'
import { fault } from '../src/util.js'
const db = openDB()
try {
  if (process.argv[2] === 'hold') transaction(db, () => fault('writer'))
  else {
    const project = String(
      db.prepare('SELECT id FROM project_identities LIMIT 1').get()!.id,
    )
    process.stdout.write('ready\n')
    transaction(db, () => {
      propose(db, project, 'race', 'Always keep the same invariant', [])
      db.prepare(
        "INSERT INTO processed_envelopes(envelope_id,processed_at) VALUES(?,datetime('now'))",
      ).run(process.argv[2])
    })
  }
} finally {
  db.close()
}
