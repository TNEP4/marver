export const meta = { title: 'Settings', viewport: 'mobile' }

export default function Settings() {
  return (
    <main style={{ padding: 24, fontFamily: 'system-ui, sans-serif', color: '#111827' }}>
      <h1 style={{ fontSize: 24, margin: '0 0 16px' }}>Settings</h1>
      <label><input type="checkbox" defaultChecked /> Email me order updates</label>
    </main>
  )
}
