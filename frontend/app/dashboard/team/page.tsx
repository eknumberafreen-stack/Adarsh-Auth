'use client'

import { useEffect, useState } from 'react'
import api from '@/lib/api'
import { useAppStore, useAuthStore } from '@/lib/store'
import toast from 'react-hot-toast'
import { PlusIcon, XMarkIcon, TrashIcon, PencilSquareIcon } from '@heroicons/react/24/outline'

export default function TeamPage() {
  const { applications, selectedApp } = useAppStore()
  const { user } = useAuthStore()
  const [application, setApplication] = useState<any>(null)
  const [loading, setLoading] = useState(false)

  // Add modal
  const [showAddModal, setShowAddModal] = useState(false)
  const [email, setEmail] = useState('')
  const [role, setRole] = useState('reseller')
  const [permissions, setPermissions] = useState<string[]>(['manage_licenses'])
  const [inviteAppIds, setInviteAppIds] = useState<string[]>([])
  const [isLifetime, setIsLifetime] = useState(true)
  const [expiresAt, setExpiresAt] = useState('')

  // Edit modal
  const [showEditModal, setShowEditModal] = useState(false)
  const [editTarget, setEditTarget] = useState<any>(null)
  const [editRole, setEditRole] = useState('reseller')
  const [editPermissions, setEditPermissions] = useState<string[]>([])
  const [saving, setSaving] = useState(false)
  const [editAppIds, setEditAppIds] = useState<string[]>([])
  const [originalAppIds, setOriginalAppIds] = useState<string[]>([])
  const [editIsLifetime, setEditIsLifetime] = useState(true)
  const [editExpiresAt, setEditExpiresAt] = useState('')

  const getDefaultExpiry = () => {
    const now = new Date()
    const pad = (n: number) => String(n).padStart(2, '0')
    return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}T${pad(now.getHours())}:${pad(now.getMinutes())}`
  }

  const toLocalISOString = (dateStr: string | Date | null | undefined) => {
    if (!dateStr) return ''
    const d = new Date(dateStr)
    const pad = (n: number) => String(n).padStart(2, '0')
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
  }

  const isStrictValidDate = (dateStr: string) => {
    if (!dateStr) return true;
    const d = new Date(dateStr);
    if (isNaN(d.getTime())) return false;
    const digits = dateStr.match(/\d+/g);
    if (!digits || digits.length < 3) return false;
    let y = parseInt(digits[0]), m = parseInt(digits[1]), day = parseInt(digits[2]);
    if (y < 1000 && parseInt(digits[2]) > 1000) {
      day = parseInt(digits[0]); m = parseInt(digits[1]); y = parseInt(digits[2]);
    }
    return d.getFullYear() === y && (d.getMonth() + 1) === m && d.getDate() === day;
  }

  const formatToDDMMYYYY = (dateStr: string | null | undefined, fallback = 'Lifetime', includeTime = false) => {
    if (!dateStr) return fallback;
    const d = new Date(dateStr);
    const day = d.getDate().toString().padStart(2, '0');
    const month = (d.getMonth() + 1).toString().padStart(2, '0');
    const year = d.getFullYear();
    if (includeTime) {
      let hours = d.getHours();
      const ampm = hours >= 12 ? 'PM' : 'AM';
      hours = hours % 12;
      hours = hours ? hours : 12;
      const minutes = d.getMinutes().toString().padStart(2, '0');
      const seconds = d.getSeconds().toString().padStart(2, '0');
      return `${day}-${month}-${year} ${hours}:${minutes}:${seconds} ${ampm}`;
    }
    return `${day}-${month}-${year}`;
  }

  useEffect(() => {
    if (selectedApp?._id) loadApplication()
  }, [selectedApp?._id])

  const openAddModal = () => {
    setInviteAppIds([selectedApp?._id || ''])
    setEmail('')
    setRole('reseller')
    setPermissions(['manage_licenses'])
    setIsLifetime(true)
    setExpiresAt('')
    setShowAddModal(true)
  }

  const loadApplication = async () => {
    if (!selectedApp?._id) return
    setLoading(true)
    try {
      const res = await api.get(`/applications/${selectedApp._id}`)
      setApplication(res.data.application)
    } catch {
      toast.error('Failed to load application')
    } finally {
      setLoading(false)
    }
  }

  // ── Add Member ──────────────────────────────────────────────────────────────
  const handleAddMember = async () => {
    if (!email) return toast.error('Enter an email')
    if (inviteAppIds.length === 0) return toast.error('Select at least one application')
    
    const expiryPayload = isLifetime ? null : expiresAt
    if (!isLifetime) {
      if (!expiresAt) return toast.error('Please specify an expiration date')
      if (!isStrictValidDate(expiresAt)) return toast.error('Invalid expiration date')
      if (new Date(expiresAt) <= new Date()) return toast.error('Expiration date must be in the future')
    }

    setSaving(true)
    try {
      const promises = inviteAppIds.map(appId => 
        api.post(`/applications/${appId}/team`, { email, role, permissions, expiresAt: expiryPayload })
      )
      await Promise.all(promises)
      
      toast.success(`Team member invited to ${inviteAppIds.length} application(s)!`)
      setShowAddModal(false)
      loadApplication()
    } catch (e: any) {
      toast.error(e.response?.data?.error || 'Failed to add team member')
    } finally {
      setSaving(false)
    }
  }

  // ── Edit Member ─────────────────────────────────────────────────────────────
  const openEditModal = async (member: any) => {
    setEditTarget(member)
    setEditRole(member.role)
    setEditPermissions([...member.permissions])
    setEditIsLifetime(!member.expiresAt)
    setEditExpiresAt(member.expiresAt ? toLocalISOString(member.expiresAt) : '')
    setShowEditModal(true)

    // Fetch all apps to see which ones this member is already assigned to
    try {
      const res = await api.get('/applications?all=true')
      const allApps = res.data.applications
      const memberAppIds = allApps
        .filter((app: any) => app.team?.some((m: any) => m.userId?.toString() === member.userId?.toString()))
        .map((app: any) => app._id)
      setEditAppIds(memberAppIds)
      setOriginalAppIds(memberAppIds)
    } catch {
      // Fallback: at minimum they're on the current app
      setEditAppIds([selectedApp?._id || ''])
      setOriginalAppIds([selectedApp?._id || ''])
    }
  }

  const handleEditMember = async () => {
    if (!selectedApp?._id) return

    const expiryPayload = editIsLifetime ? null : editExpiresAt
    if (!editIsLifetime) {
      if (!editExpiresAt) return toast.error('Please specify an expiration date')
      if (!isStrictValidDate(editExpiresAt)) return toast.error('Invalid expiration date')
      if (new Date(editExpiresAt) <= new Date()) return toast.error('Expiration date must be in the future')
    }

    setSaving(true)
    try {
      // 1. Update role/permissions/expiresAt on current app
      await api.patch(`/applications/${selectedApp._id}/team/${editTarget.userId}`, {
        role: editRole,
        permissions: editPermissions,
        expiresAt: expiryPayload
      })

      // 2. Add to newly checked apps
      const appsToAdd = editAppIds.filter(id => !originalAppIds.includes(id))
      for (const appId of appsToAdd) {
        try {
          await api.post(`/applications/${appId}/team`, {
            email: editTarget.userEmail,
            role: editRole,
            permissions: editPermissions,
            expiresAt: expiryPayload
          })
        } catch (e: any) {
          toast.error(e.response?.data?.error || 'Failed to add to an app')
        }
      }

      // 3. Remove from unchecked apps
      const appsToRemove = originalAppIds.filter(id => !editAppIds.includes(id))
      for (const appId of appsToRemove) {
        try {
          await api.delete(`/applications/${appId}/team/${editTarget.userId}`)
        } catch (e: any) {
          toast.error(e.response?.data?.error || 'Failed to remove from an app')
        }
      }

      toast.success('Member updated!')
      setShowEditModal(false)
      loadApplication()
    } catch (e: any) {
      toast.error(e.response?.data?.error || 'Failed to update member')
    } finally {
      setSaving(false)
    }
  }

  // ── Remove Member ───────────────────────────────────────────────────────────
  const handleRemoveMember = async (userId: string) => {
    if (!selectedApp?._id) return
    if (!confirm('Are you sure you want to remove this member and all their access to your applications?')) return
    try {
      await api.delete(`/applications/${selectedApp._id}/team/${userId}?all=true`)
      toast.success('Member removed and all access revoked')
      loadApplication()
    } catch (e: any) {
      toast.error(e.response?.data?.error || 'Failed to remove member')
    }
  }

  const togglePermission = (perm: string) => {
    setPermissions(prev => prev.includes(perm) ? prev.filter(p => p !== perm) : [...prev, perm])
  }

  const toggleEditPermission = (perm: string) => {
    setEditPermissions(prev => prev.includes(perm) ? prev.filter(p => p !== perm) : [...prev, perm])
  }

  const toggleEditApp = (appId: string) => {
    setEditAppIds(prev => prev.includes(appId) ? prev.filter(id => id !== appId) : [...prev, appId])
  }

  const isOwner = application?.userId === user?.id

  // ── Permission Checkboxes (reusable) ────────────────────────────────────────
  const PermissionCheckboxes = ({ perms, toggle, currentRole }: { perms: string[], toggle: (p: string) => void, currentRole: string }) => (
    <div className="space-y-2.5 bg-black/20 p-3 rounded-xl border border-white/5">
      <label className="flex items-center gap-3 cursor-pointer">
        <input type="checkbox" checked={perms.includes('manage_licenses')} onChange={() => toggle('manage_licenses')} className="rounded border-white/20 bg-black/50 text-indigo-500 focus:ring-indigo-500 focus:ring-offset-0" />
        <span className="text-sm text-gray-300">Manage Licenses</span>
      </label>
      <label className="flex items-center gap-3 cursor-pointer">
        <input type="checkbox" checked={perms.includes('manage_users')} onChange={() => toggle('manage_users')} className="rounded border-white/20 bg-black/50 text-indigo-500 focus:ring-indigo-500 focus:ring-offset-0" />
        <span className="text-sm text-gray-300">Manage Users & Sessions</span>
      </label>
      <label className="flex items-center gap-3 cursor-pointer">
        <input type="checkbox" checked={perms.includes('view_logs')} onChange={() => toggle('view_logs')} className="rounded border-white/20 bg-black/50 text-indigo-500 focus:ring-indigo-500 focus:ring-offset-0" />
        <span className="text-sm text-gray-300">View Logs & Stats</span>
      </label>
      {currentRole === 'manager' && (
        <label className="flex items-center gap-3 cursor-pointer">
          <input type="checkbox" checked={perms.includes('manage_settings')} onChange={() => toggle('manage_settings')} className="rounded border-white/20 bg-black/50 text-indigo-500 focus:ring-indigo-500 focus:ring-offset-0" />
          <span className="text-sm text-gray-300">Edit Application Settings</span>
        </label>
      )}
    </div>
  )

  const formatExpiry = (expiresAt: string | null) => {
    if (!expiresAt) return <span className="text-emerald-400 font-medium">Lifetime</span>
    const d = new Date(expiresAt)
    if (d < new Date()) {
      return <span className="text-rose-400 font-semibold bg-rose-500/10 px-2 py-0.5 rounded border border-rose-500/20">Expired</span>
    }
    return <span className="text-gray-300 font-medium">{formatToDDMMYYYY(expiresAt, 'Lifetime', true)}</span>
  }

  return (
    <div>
      {/* Header */}
      <div className="flex flex-wrap justify-between items-center gap-3 mb-6">
        <h1 className="text-2xl font-bold">Team Management</h1>
        <button
          onClick={openAddModal}
          className="btn btn-primary w-full sm:w-auto flex items-center justify-center gap-2"
          disabled={!selectedApp?._id || !isOwner}
        >
          <PlusIcon className="w-4 h-4" /> Invite Member
        </button>
      </div>

      {applications.length === 0 ? (
        <div className="text-center py-12 text-gray-400">Create an application first</div>
      ) : (
        <>

          {loading ? (
            <div className="flex justify-center py-12">
              <div className="animate-spin rounded-full h-10 w-10 border-t-2 border-b-2 border-indigo-500" />
            </div>
          ) : !application ? (
            <div className="text-center py-12 text-gray-400">Could not load application details.</div>
          ) : (
            <>
              {!isOwner && (
                <div className="mb-6 p-4 rounded-xl border border-indigo-500/20 bg-indigo-500/10 text-indigo-200 text-sm">
                  You are viewing this application as a Team Member (Role: {application.team?.find((m: any) => m.userId === user?.id)?.role || 'Unknown'}). Only the owner can invite or remove members.
                </div>
              )}

              {application.team?.length === 0 ? (
                <div className="text-center py-12 text-gray-400 border border-white/5 rounded-2xl bg-white/[0.02]">
                  No team members yet. Invite someone to help manage your application!
                </div>
              ) : (
                <div className="card overflow-hidden p-0 border border-white/10 bg-slate-950/50">
                  {/* Mobile & Tablet Cards (< lg) */}
                  <div className="lg:hidden divide-y divide-white/[0.06] md:divide-y-0 md:grid md:grid-cols-2 md:gap-3 md:p-4">
                    {application.team?.map((member: any) => (
                      <div key={member.userId} className="p-4 space-y-3 md:rounded-2xl md:border md:border-white/[0.08] md:bg-black/25">
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0">
                            <p className="text-sm text-white font-semibold truncate">{member.userEmail || member.userId}</p>
                            {member.userName && <p className="text-[11px] text-gray-500 truncate">{member.userName}</p>}
                            <div className="mt-1.5 flex items-center gap-2 flex-wrap">
                              <span className={`px-2 py-0.5 text-xs rounded-full font-medium ${
                                member.role === 'manager' ? 'bg-purple-500/20 text-purple-300' : 'bg-blue-500/20 text-blue-300'
                              }`}>
                                {member.role.charAt(0).toUpperCase() + member.role.slice(1)}
                              </span>
                              <span className="px-2 py-0.5 rounded-full bg-white/5 text-gray-300 text-[11px] border border-white/10">
                                By: {member.addedByName || 'Owner'}
                              </span>
                            </div>
                          </div>
                          {isOwner && (
                            <div className="flex items-center gap-1 shrink-0">
                              <button
                                onClick={() => openEditModal(member)}
                                className="p-2 rounded-lg text-indigo-400 hover:bg-indigo-500/10 transition-colors"
                                title="Edit member"
                              >
                                <PencilSquareIcon className="w-4 h-4" />
                              </button>
                              <button
                                onClick={() => handleRemoveMember(member.userId)}
                                className="p-2 rounded-lg text-rose-400 hover:bg-rose-500/10 transition-colors"
                                title="Remove member"
                              >
                                <TrashIcon className="w-4 h-4" />
                              </button>
                            </div>
                          )}
                        </div>

                        <div className="flex flex-wrap gap-1">
                          {member.permissions.map((p: string) => (
                            <span key={p} className="px-2 py-0.5 bg-white/5 border border-white/10 rounded text-[10px] text-gray-300 uppercase tracking-wider">
                              {p.replace('_', ' ')}
                            </span>
                          ))}
                        </div>

                        <div className="grid grid-cols-2 gap-2 rounded-xl border border-white/[0.06] bg-black/30 p-2.5 text-xs">
                          <div>
                            <p className="text-[10px] uppercase text-slate-500 font-bold">Expiry</p>
                            <div className="mt-0.5">{formatExpiry(member.expiresAt)}</div>
                          </div>
                          <div>
                            <p className="text-[10px] uppercase text-slate-500 font-bold">Added</p>
                            <p className="text-gray-400 mt-0.5">{new Date(member.addedAt).toLocaleDateString()}</p>
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>

                  {/* Desktop Table (>= lg) */}
                  <div className="hidden lg:block overflow-x-auto">
                    <table className="w-full text-sm">
                      <thead>
                        <tr className="border-b border-white/10">
                          <th className="text-left px-4 py-4 text-gray-400 font-medium">Member</th>
                          <th className="text-left px-4 py-4 text-gray-400 font-medium">Role</th>
                          <th className="text-left px-4 py-4 text-gray-400 font-medium">Permissions</th>
                          <th className="text-left px-4 py-4 text-gray-400 font-medium">Added By</th>
                          <th className="text-left px-4 py-4 text-gray-400 font-medium">Expiry</th>
                          <th className="text-left px-4 py-4 text-gray-400 font-medium">Added</th>
                          <th className="px-4 py-4 text-right">Actions</th>
                        </tr>
                      </thead>
                      <tbody>
                        {application.team?.map((member: any) => (
                          <tr key={member.userId} className="border-b border-white/5 hover:bg-white/[0.02] transition-colors">
                            <td className="px-4 py-3">
                              <div>
                                <p className="text-sm text-white font-medium">{member.userEmail || member.userId}</p>
                                {member.userName && <p className="text-[11px] text-gray-500">{member.userName}</p>}
                              </div>
                            </td>
                            <td className="px-4 py-3">
                              <span className={`px-2 py-0.5 text-xs rounded-full font-medium ${
                                member.role === 'manager' ? 'bg-purple-500/20 text-purple-300' : 'bg-blue-500/20 text-blue-300'
                              }`}>
                                {member.role.charAt(0).toUpperCase() + member.role.slice(1)}
                              </span>
                            </td>
                            <td className="px-4 py-3 text-gray-400 text-xs">
                              <div className="flex flex-wrap gap-1">
                                {member.permissions.map((p: string) => (
                                  <span key={p} className="px-1.5 py-0.5 bg-white/5 rounded text-[10px] uppercase tracking-wider">{p.replace('_', ' ')}</span>
                                ))}
                              </div>
                            </td>
                            <td className="px-4 py-3">
                              <span className="px-2 py-0.5 rounded-full bg-white/5 text-gray-300 text-[11px] border border-white/10">
                                {member.addedByName || 'Owner'}
                              </span>
                            </td>
                            <td className="px-4 py-3 text-xs">
                              {formatExpiry(member.expiresAt)}
                            </td>
                            <td className="px-4 py-3 text-gray-500 text-xs">
                              {new Date(member.addedAt).toLocaleDateString()}
                            </td>
                            <td className="px-4 py-3 text-right">
                              {isOwner && (
                                <div className="flex items-center justify-end gap-1">
                                  <button
                                    onClick={() => openEditModal(member)}
                                    className="p-1.5 rounded-lg text-indigo-400 hover:bg-indigo-500/10 transition-colors inline-flex"
                                    title="Edit member"
                                  >
                                    <PencilSquareIcon className="w-4 h-4" />
                                  </button>
                                  <button
                                    onClick={() => handleRemoveMember(member.userId)}
                                    className="p-1.5 rounded-lg text-rose-400 hover:bg-rose-500/10 transition-colors inline-flex"
                                    title="Remove member"
                                  >
                                    <TrashIcon className="w-4 h-4" />
                                  </button>
                                </div>
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
            </>
          )}
        </>
      )}

      {/* ── Add Member Modal ────────────────────────────────────────────── */}
      {showAddModal && (
        <div className="fixed inset-0 bg-black/60 flex items-center justify-center p-4 z-50 backdrop-blur-sm animate-modal-backdrop">
          <div className="card max-w-md w-full border border-white/10 bg-[#0f1015] p-5 sm:p-6 max-h-[90vh] overflow-y-auto animate-modal-in">
            <div className="flex justify-between items-center mb-6">
              <h2 className="text-xl font-bold">Invite Team Member</h2>
              <button onClick={() => setShowAddModal(false)} className="text-gray-400 hover:text-white"><XMarkIcon className="w-5 h-5" /></button>
            </div>
            
            <div className="space-y-5">
              <div>
                <label className="block text-sm font-medium mb-2 text-gray-300">User Email <span className="text-rose-400">*</span></label>
                <input
                  type="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  className="input w-full bg-black/20"
                  placeholder="user@example.com"
                />
                <p className="text-[11px] text-gray-500 mt-1.5">The user must already be registered on Adarsh Auth.</p>
              </div>
              
              <div>
                <label className="block text-sm font-medium mb-2 text-gray-300">Role</label>
                <select value={role} onChange={(e) => setRole(e.target.value)} className="input w-full bg-black/20">
                  <option value="reseller">Reseller (Limited Access)</option>
                  <option value="manager">Manager (Admin Access)</option>
                </select>
                <p className="text-[11px] text-gray-500 mt-1.5">
                  {role === 'reseller' ? 'Resellers can only generate and manage licenses they created.' : 'Managers can see all licenses and change app settings.'}
                </p>
              </div>
              
              <div>
                <label className="block text-sm font-medium mb-3 text-gray-300">Permissions</label>
                <PermissionCheckboxes perms={permissions} toggle={togglePermission} currentRole={role} />
              </div>

              <div>
                <div className="flex items-center justify-between mb-2">
                  <label className="block text-sm font-medium text-gray-300">Expiry Date</label>
                  <label className="flex items-center gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={isLifetime}
                      onChange={(e) => {
                        setIsLifetime(e.target.checked)
                        if (e.target.checked) setExpiresAt('')
                        else setExpiresAt(getDefaultExpiry())
                      }}
                      className="rounded border-white/20 bg-black/50 text-indigo-500 focus:ring-indigo-500 focus:ring-offset-0 w-3.5 h-3.5"
                    />
                    <span className="text-xs text-gray-400">Lifetime Access</span>
                  </label>
                </div>
                {!isLifetime && (
                  <input
                    type="datetime-local"
                    value={expiresAt}
                    onChange={(e) => setExpiresAt(e.target.value)}
                    className="input w-full bg-black/20 text-sm"
                  />
                )}
              </div>

              <div>
                <label className="block text-sm font-medium mb-3 text-gray-300">Assign to Applications</label>
                <div className="space-y-2 max-h-40 overflow-y-auto pr-2 custom-scrollbar">
                  {applications.map((app: any) => (
                    <label key={app._id} className="flex items-center gap-3 p-2.5 rounded-xl border border-white/5 bg-white/[0.02] hover:bg-white/[0.05] transition-all cursor-pointer group">
                      <input
                        type="checkbox"
                        checked={inviteAppIds.includes(app._id)}
                        onChange={(e) => {
                          if (e.target.checked) setInviteAppIds([...inviteAppIds, app._id])
                          else setInviteAppIds(inviteAppIds.filter(id => id !== app._id))
                        }}
                        className="w-4 h-4 rounded border-white/10 bg-black/20 text-indigo-500 focus:ring-offset-0 focus:ring-0"
                      />
                      <span className="text-sm text-gray-300 group-hover:text-white transition-colors">{app.name}</span>
                    </label>
                  ))}
                </div>
              </div>
              
              <div className="flex gap-3 pt-2">
                <button onClick={() => setShowAddModal(false)} className="btn bg-white/5 hover:bg-white/10 text-white flex-1 border border-white/10">Cancel</button>
                <button onClick={handleAddMember} disabled={!email} className="btn btn-primary flex-1 disabled:opacity-50">Send Invite</button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ── Edit Member Modal ───────────────────────────────────────────── */}
      {showEditModal && editTarget && (
        <div className="fixed inset-0 bg-black/60 flex items-center justify-center p-4 z-50 backdrop-blur-sm animate-modal-backdrop">
          <div className="card max-w-md w-full border border-white/10 bg-[#0f1015] p-5 sm:p-6 max-h-[90vh] overflow-y-auto animate-modal-in">
            <div className="flex justify-between items-center mb-6">
              <div>
                <h2 className="text-xl font-bold">Edit Team Member</h2>
                <p className="text-sm text-gray-400 mt-1">{editTarget.userEmail || editTarget.userId}</p>
              </div>
              <button onClick={() => setShowEditModal(false)} className="text-gray-400 hover:text-white"><XMarkIcon className="w-5 h-5" /></button>
            </div>
            
            <div className="space-y-5">
              <div>
                <label className="block text-sm font-medium mb-2 text-gray-300">Role</label>
                <select value={editRole} onChange={(e) => setEditRole(e.target.value)} className="input w-full bg-black/20">
                  <option value="reseller">Reseller (Limited Access)</option>
                  <option value="manager">Manager (Admin Access)</option>
                </select>
                <p className="text-[11px] text-gray-500 mt-1.5">
                  {editRole === 'reseller' ? 'Resellers can only generate and manage licenses they created.' : 'Managers can see all licenses and change app settings.'}
                </p>
              </div>
              
              <div>
                <label className="block text-sm font-medium mb-3 text-gray-300">Permissions</label>
                <PermissionCheckboxes perms={editPermissions} toggle={toggleEditPermission} currentRole={editRole} />
              </div>

              <div>
                <div className="flex items-center justify-between mb-2">
                  <label className="block text-sm font-medium text-gray-300">Expiry Date</label>
                  <label className="flex items-center gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={editIsLifetime}
                      onChange={(e) => {
                        setEditIsLifetime(e.target.checked)
                        if (e.target.checked) setEditExpiresAt('')
                        else setEditExpiresAt(getDefaultExpiry())
                      }}
                      className="rounded border-white/20 bg-black/50 text-indigo-500 focus:ring-indigo-500 focus:ring-offset-0 w-3.5 h-3.5"
                    />
                    <span className="text-xs text-gray-400">Lifetime Access</span>
                  </label>
                </div>
                {!editIsLifetime && (
                  <input
                    type="datetime-local"
                    value={editExpiresAt}
                    onChange={(e) => setEditExpiresAt(e.target.value)}
                    className="input w-full bg-black/20 text-sm"
                  />
                )}
              </div>

              <div>
                <label className="block text-sm font-medium mb-3 text-gray-300">Assigned Applications</label>
                <div className="space-y-2.5 bg-black/20 p-3 rounded-xl border border-white/5 max-h-40 overflow-y-auto">
                  {applications.map((app: any) => (
                    <label key={app._id} className="flex items-center gap-3 cursor-pointer">
                      <input 
                        type="checkbox" 
                        checked={editAppIds.includes(app._id)} 
                        onChange={() => toggleEditApp(app._id)} 
                        className="rounded border-white/20 bg-black/50 text-indigo-500 focus:ring-indigo-500 focus:ring-offset-0" 
                      />
                      <span className="text-sm text-gray-300">{app.name}</span>
                      {originalAppIds.includes(app._id) && <span className="text-[10px] text-gray-600">(current)</span>}
                    </label>
                  ))}
                </div>
                <p className="text-[11px] text-gray-500 mt-1.5">Check/uncheck to add or remove this member from your applications.</p>
              </div>
              
              <div className="flex gap-3 pt-2">
                <button onClick={() => setShowEditModal(false)} className="btn bg-white/5 hover:bg-white/10 text-white flex-1 border border-white/10">Cancel</button>
                <button onClick={handleEditMember} disabled={saving} className="btn btn-primary flex-1 disabled:opacity-50">
                  {saving ? 'Saving...' : 'Save Changes'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
