export type Locality = 'portable' | 'machine'
const localSignal = /(?:\/Volumes\/|\/private\/|\/var\/folders\/|\/tmp\/|[A-Za-z]:\\)|(?:^|\s)(?:本机|这台机器|此机器|本设备)(?=\s|$|[，。；：,.;:])|localhost:\d+|127\.0\.0\.1:\d+|\[::1\]:\d+/iu

export function detectMachineLocal(text: string): boolean {
  return localSignal.test(text)
}

export function localityForCandidate(content: string, sessionSummary = false): Locality {
  return sessionSummary || detectMachineLocal(content) ? 'machine' : 'portable'
}

// Both predicates require a trusted server-resolved machine id.
export function visibleMemory(machineId: string) {
  return { sql: "(m.locality = 'portable' OR (m.locality = 'machine' AND m.machine_id = ?))", params: [machineId] }
}
export function visibleSession(machineId: string) {
  return { sql: 's.machine_id = ?', params: [machineId] }
}
export function visibleMemoryRow(row: { locality: string; machine_id: string | null }, machineId: string): boolean {
  return row.locality === 'portable' || (row.locality === 'machine' && row.machine_id === machineId)
}
export function visibleSessionRow(row: { machine_id: string }, machineId: string): boolean {
  return row.machine_id === machineId
}
