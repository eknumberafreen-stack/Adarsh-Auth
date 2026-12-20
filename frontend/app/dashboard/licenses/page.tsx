'use client'

import { useEffect, useRef, useState } from 'react'
import api from '@/lib/api'
import { useAppStore } from '@/lib/store'
import toast from 'react-hot-toast'
import { PlusIcon, XMarkIcon, EllipsisVerticalIcon, DocumentDuplicateIcon } from '@heroicons/react/24/outline'

// ── 3-dot dropdown per license row ───────────────────────────────────────────
function LicenseMenu({ license, onEdit, onPause, onRevoke, onBlacklist, onDelete, onCopy }: any) {
  const [open, setOpen] = useState(false)
  const [menuPos, setMenuPos] = useState<{ top: number; right: number; openUp: boolean }>({
    top: 0,
    right: 0,
    openUp: false,
  })
  const ref = useRef<HTMLDivElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const handler = (e: MouseEvent) => {
      const target = e.target as Node
      if (ref.current?.contains(target) || menuRef.current?.contains(target)) return
      setOpen(false)
    }
    const scrollHandler = () => setOpen(false)
    document.addEventListener('mousedown', handler)
    window.addEventListener('scroll', scrollHandler, true)
    return () => {
      document.removeEventListener('mousedown', handler)
      window.removeEventListener('scroll', scrollHandler, true)
    }
  }, [])

  const toggleMenu = () => {
    if (!open && ref.current) {
      const rect = ref.current.getBoundingClientRect()
      const menuHeight = 280
      const openUp = rect.bottom + menuHeight > window.innerHeight && rect.top > menuHeight
      setMenuPos({
        top: openUp ? rect.top - 4 : rect.bottom + 4,
        right: Math.max(window.innerWidth - rect.right, 12),
        openUp,
      })
    }
    setOpen((prev) => !prev)
  }

  return (
    <div className="relative" ref={ref}>
      <button
        type="button"
        onClick={toggleMenu}
        aria-label={`Actions for license ${license.key}`}
        className="p-2 rounded-lg hover:bg-dark-hover text-gray-400 hover:text-white transition-colors"
      >
        <EllipsisVerticalIcon className="w-5 h-5" />
      </button>

      {open && (
        <div
          ref={menuRef}
          className="fixed w-48 max-h-[calc(100vh-24px)] overflow-y-auto bg-[#1a1a24] border border-dark-border rounded-xl shadow-2xl z-[9999] py-1"
          style={{
            top: menuPos.openUp ? undefined : menuPos.top,
            bottom: menuPos.openUp ? window.innerHeight - menuPos.top : undefined,
            right: menuPos.right,
          }}
        >
          <button onClick={() => { setOpen(false); onCopy(license.key) }} className="w-full text-left px-4 py-2.5 text-sm text-gray-200 hover:bg-dark-hover transition-colors flex items-center gap-2">
            <span>📋</span> Copy Key
          </button>
          <button onClick={() => { setOpen(false); onEdit(license) }} className="w-full text-left px-4 py-2.5 text-sm text-gray-200 hover:bg-dark-hover transition-colors flex items-center gap-2">
            <span>✏️</span> Edit
          </button>
          <button onClick={() => { setOpen(false); onPause(license) }} className="w-full text-left px-4 py-2.5 text-sm text-yellow-400 hover:bg-yellow-500/10 transition-colors flex items-center gap-2">
            <span>{license.paused ? '▶️' : '⏸️'}</span> {license.paused ? 'Unpause' : 'Pause'}
          </button>
          {!license.revoked ? (
            <button onClick={() => { setOpen(false); onRevoke(license._id) }} className="w-full text-left px-4 py-2.5 text-sm text-orange-400 hover:bg-orange-500/10 transition-colors flex items-center gap-2">
              <span>🚫</span> Ban
            </button>
          ) : (
            <button onClick={() => { setOpen(false); onRevoke(license._id, true) }} className="w-full text-left px-4 py-2.5 text-sm text-green-400 hover:bg-green-500/10 transition-colors flex items-center gap-2">
              <span>✅</span> Unban
            </button>
          )}
          <button onClick={() => { setOpen(false); onBlacklist(license) }} className="w-full text-left px-4 py-2.5 text-sm text-red-400 hover:bg-red-500/10 transition-colors flex items-center gap-2">
            <span>⛔</span> Full Ban
          </button>
          <button onClick={() => { setOpen(false); onDelete(license._id) }} className="w-full text-left px-4 py-2.5 text-sm text-red-500 hover:bg-red-500/10 transition-colors flex items-center gap-2">
            <span>🗑️</span> Delete
          </button>
        </div>
      )}
    </div>
  )
}

const getCreatorDisplay = (creator: any, appOwnerId?: string) => {
  if (!creator) return 'Owner';
  const creatorId = typeof creator === 'string' ? creator : creator._id;
  if (appOwnerId && creatorId === appOwnerId) return 'Owner';
  if (typeof creator === 'object') {
    return creator.username || creator.email || 'Owner';
  }
  return 'Owner';
};

const formatToDDMMYYYY = (dateStr: string | null | undefined, fallback = 'Never', includeTime = false) => {
  if (!dateStr) return fallback;
  const d = new Date(dateStr);
  if (isNaN(d.getTime())) return fallback;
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
};

// ── Main Page ─────────────────────────────────────────────────────────────────
export default function Licenses() {
  const { applications, selectedApp } = useAppStore()
  const [licenses, setLicenses] = useState<any[]>([])
  const [loading, setLoading] = useState(false)
  const [currentPage, setCurrentPage] = useState(1)
  const [totalPages, setTotalPages] = useState(1)
  const [totalLicenses, setTotalLicenses] = useState(0)
  const limit = 20

  // Generate modal
  const [showGenerateModal, setShowGenerateModal] = useState(false)
  const [form, setForm] = useState({
    count: 1, mask: '', uppercase: true,
    subscriptionLevel: 1, note: '',
    expiryUnit: 'days', expiryDuration: 30
  })

  // Edit modal
  const [showEditModal, setShowEditModal] = useState(false)
  const [editTarget, setEditTarget] = useState<any>(null)
  const [editData, setEditData] = useState({ note: '', subscriptionLevel: 1, expiryUnit: 'days', expiryDuration: 30 })

  // Blacklist modal
  const [showBlacklistModal, setShowBlacklistModal] = useState(false)
  const [blacklistTarget, setBlacklistTarget] = useState<any>(null)
  const [blacklistReason, setBlacklistReason] = useState('')

  // Custom Confirm Modal
  const [confirmModal, setConfirmModal] = useState({
    show: false,
    title: '',
    message: '',
    onConfirm: () => {},
    type: 'danger' as 'danger' | 'warning' | 'info',
    confirmText: 'Confirm'
  })

  const [selectedLicenseIds, setSelectedLicenseIds] = useState<string[]>([])

  useEffect(() => { 
    if (selectedApp?._id) {
      setCurrentPage(1)
      loadLicenses(1) 
    } 
  }, [selectedApp?._id])

  const loadLicenses = async (page = currentPage) => {
    if (!selectedApp?._id) return
    setLoading(true)
    try {
      const res = await api.get(`/licenses/application/${selectedApp._id}?page=${page}&limit=${limit}`)
      setLicenses(res.data.licenses)
      setTotalPages(res.data.pagination.pages)
      setTotalLicenses(res.data.pagination.total)
      setSelectedLicenseIds([]) // reset selections
    } catch { toast.error('Failed to load licenses') }
    finally { setLoading(false) }
  }

  const handlePageChange = (newPage: number) => {
    if (newPage < 1 || newPage > totalPages) return
    setCurrentPage(newPage)
    loadLicenses(newPage)
  }

  const handleBulkAction = async (action: 'revoke' | 'unrevoke' | 'pause' | 'unpause' | 'delete') => {
    if (selectedLicenseIds.length === 0) return toast.error('No licenses selected')

    const execute = async () => {
      try {
        await api.post('/licenses/bulk-action', {
          licenseIds: selectedLicenseIds,
          action,
          applicationId: selectedApp._id
        })
        toast.success(`Bulk action '${action}' successfully completed on ${selectedLicenseIds.length} license(s).`)
        setSelectedLicenseIds([])
        loadLicenses()
      } catch (e: any) {
        toast.error(e.response?.data?.error || 'Bulk action failed')
      }
      setConfirmModal(prev => ({ ...prev, show: false }))
    }

    if (action === 'delete') {
      setConfirmModal({
        show: true,
        title: 'Bulk Delete Keys?',
        message: `Are you sure you want to permanently delete all ${selectedLicenseIds.length} selected license keys? The users created by these keys will also be deleted. This is irreversible!`,
        type: 'danger',
        confirmText: 'Delete Selected',
        onConfirm: execute
      })
    } else if (action === 'revoke') {
      setConfirmModal({
        show: true,
        title: 'Bulk Ban/Revoke Keys?',
        message: `Are you sure you want to revoke all ${selectedLicenseIds.length} selected license keys? The users created by these keys will also be banned.`,
        type: 'warning',
        confirmText: 'Revoke Selected',
        onConfirm: execute
      })
    } else {
      execute()
    }
  }

  const handleBulkCopyKeys = () => {
    if (selectedLicenseIds.length === 0) return toast.error('No licenses selected')
    const selectedKeys = licenses
      .filter(l => selectedLicenseIds.includes(l._id))
      .map(l => l.key)
      .join('\n')
    
    navigator.clipboard.writeText(selectedKeys)
    toast.success(`Copied ${selectedLicenseIds.length} key(s) to clipboard!`)
  }

  const handleDeleteAllLicenses = async () => {
    setConfirmModal({
      show: true,
      title: 'DELETE ALL LICENSES?',
      message: `DANGER: Are you sure you want to delete ALL licenses for "${selectedApp.name}"? This will permanently delete all keys AND all users created by them. This cannot be undone!`,
      type: 'danger',
      confirmText: 'DELETE ALL',
      onConfirm: async () => {
        try {
          await api.delete(`/licenses/application/${selectedApp._id}/all`)
          toast.success('All application licenses successfully deleted.')
          loadLicenses()
        } catch (e: any) {
          toast.error(e.response?.data?.error || 'Failed to delete all licenses')
        }
        setConfirmModal(prev => ({ ...prev, show: false }))
      }
    })
  }

  // ── Actions ────────────────────────────────────────────────────────────────
  const generateLicenses = async () => {
    if (!selectedApp?._id) return
    try {
      await api.post('/licenses/generate', {
        applicationId: selectedApp._id,
        count: form.count,
        mask: form.mask || null,
        uppercase: form.uppercase,
        subscriptionLevel: form.subscriptionLevel,
        note: form.note || null,
        expiryUnit: form.expiryUnit,
        expiryDuration: form.expiryUnit !== 'lifetime' ? form.expiryDuration : null
      })
      toast.success(`${form.count} license(s) generated!`)
      setShowGenerateModal(false)
      loadLicenses()
    } catch (e: any) {
      toast.error(e.response?.data?.error || 'Failed to generate')
    }
  }

  const copyKey = (key: string) => {
    navigator.clipboard.writeText(key)
    toast.success('Copied!')
  }

  const openEditModal = (license: any) => {
    setEditTarget(license)
    setEditData({
      note: license.note || '',
      subscriptionLevel: license.subscriptionLevel || 1,
      expiryUnit: license.expiryUnit || 'days',
      expiryDuration: license.expiryDuration || 30
    })
    setShowEditModal(true)
  }

  const saveEdit = async () => {
    try {
      await api.patch(`/licenses/${editTarget._id}`, editData)
      toast.success('License updated!')
      setShowEditModal(false)
      loadLicenses()
    } catch { toast.error('Failed to update') }
  }

  const pauseLicense = async (license: any) => {
    try {
      await api.post(`/licenses/${license._id}/${license.paused ? 'unpause' : 'pause'}`)
      toast.success(license.paused ? 'License unpaused' : 'License paused')
      loadLicenses()
    } catch { toast.error('Failed to update') }
  }

  const revokeLicense = async (id: string, unrevoke = false) => {
    if (unrevoke) {
      try {
        await api.post(`/licenses/${id}/unrevoke`)
        toast.success('License unrevoked')
        loadLicenses()
      } catch { toast.error('Failed to update') }
      return
    }

    setConfirmModal({
      show: true,
      title: 'Revoke License?',
      message: 'Are you sure you want to revoke this license? The user created by this key will also be banned and lose access immediately.',
      type: 'warning',
      confirmText: 'Revoke Now',
      onConfirm: async () => {
        try {
          await api.post(`/licenses/${id}/revoke`)
          toast.success('License revoked')
          loadLicenses()
        } catch { toast.error('Failed to update') }
        setConfirmModal(prev => ({ ...prev, show: false }))
      }
    })
  }

  const openBlacklistModal = (license: any) => {
    setBlacklistTarget(license)
    setBlacklistReason('')
    setShowBlacklistModal(true)
  }

  const executeBlacklist = async () => {
    try {
      await api.post(`/licenses/${blacklistTarget._id}/blacklist`, { reason: blacklistReason })
      toast.success('License blacklisted!')
      setShowBlacklistModal(false)
      loadLicenses()
    } catch { toast.error('Failed to blacklist') }
  }

  const deleteLicense = async (id: string) => {
    setConfirmModal({
      show: true,
      title: 'Delete License?',
      message: 'Are you sure you want to delete this license key? The user created by this key will also be deleted. This action cannot be undone.',
      type: 'danger',
      confirmText: 'Delete Key',
      onConfirm: async () => {
        try {
          await api.delete(`/licenses/${id}`)
          toast.success('License deleted')
          loadLicenses()
        } catch { toast.error('Failed to delete') }
        setConfirmModal(prev => ({ ...prev, show: false }))
      }
    })
  }

  const getStatusBadge = (license: any) => {
    if (license.blacklisted) return <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-md bg-rose-500/10 border border-rose-500/25 text-xs font-bold text-rose-300 uppercase tracking-wider">Blacklisted</span>
    if (license.revoked) return <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-md bg-rose-500/10 border border-rose-500/20 text-xs font-bold text-rose-300 uppercase tracking-wider">Revoked</span>
    if (license.paused) return <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-md bg-purple-500/10 border border-purple-500/20 text-xs font-bold text-purple-300 uppercase tracking-wider">Paused</span>
    if (license.used) return <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-md bg-emerald-500/10 border border-emerald-500/20 text-xs font-bold text-emerald-300 uppercase tracking-wider">Used</span>
    return <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-md bg-blue-500/10 border border-blue-500/20 text-xs font-bold text-blue-300 uppercase tracking-wider">Available</span>
  }

  return (
    <div>
      <style dangerouslySetInnerHTML={{__html: `
        .premium-card-indigo {
          background: linear-gradient(180deg, rgba(16, 17, 26, 0.75) 0%, rgba(9, 10, 15, 0.9) 100%);
          border: 1px solid rgba(99, 102, 241, 0.18);
          box-shadow: 0 15px 35px rgba(0, 0, 0, 0.55), 0 0 15px rgba(99, 102, 241, 0.03), inset 0 1px 0 rgba(255, 255, 255, 0.02);
          backdrop-filter: blur(20px);
          transition: all 0.3s cubic-bezier(0.16, 1, 0.3, 1);
        }
        .premium-input {
          background: rgba(0, 0, 0, 0.4) !important;
          border: 1px solid rgba(255, 255, 255, 0.08) !important;
          border-radius: 12px !important;
          color: #fff !important;
          padding: 0.75rem 1rem !important;
          transition: all 0.2s ease !important;
          width: 100%;
        }
        .premium-input:focus {
          border-color: rgba(99, 102, 241, 0.5) !important;
          box-shadow: 0 0 12px rgba(99, 102, 241, 0.2) !important;
          background: rgba(0, 0, 0, 0.55) !important;
          outline: none !important;
        }
      `}} />

      {/* Header */}
      <div className="flex flex-wrap justify-between items-center gap-3 mb-6">
        <h1 className="text-2xl sm:text-3xl font-black text-white tracking-tight">Licenses</h1>
        <div className="flex items-center gap-3 w-full sm:w-auto">
          <button
            onClick={() => setShowGenerateModal(true)}
            className="w-full sm:w-auto justify-center px-5 py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-xs font-bold uppercase tracking-wider text-white shadow-[0_0_15px_rgba(99,102,241,0.2)] hover:shadow-[0_0_20px_rgba(99,102,241,0.35)] transition-all flex items-center gap-2 disabled:opacity-50 disabled:cursor-not-allowed"
            disabled={!selectedApp?._id}
          >
            <PlusIcon className="w-4 h-4" /> Generate Licenses
          </button>
        </div>
      </div>

      {applications.length === 0 ? (
        <div className="text-center py-12 text-gray-400">Create an application first</div>
      ) : (
        <>
          {loading ? (
            <div className="flex justify-center py-12">
              <div className="animate-spin rounded-full h-10 w-10 border-t-2 border-b-2 border-indigo-500" />
            </div>
          ) : licenses.length === 0 ? (
            <div className="text-center py-12 text-gray-400">No licenses yet. Generate your first one!</div>
          ) : (
            <div className={`premium-card-indigo rounded-2xl overflow-hidden p-0 relative ${selectedLicenseIds.length > 0 ? 'mb-28 sm:mb-20' : ''}`}>
              {(() => {
                const showCreatedBy = !!(selectedApp?.team && selectedApp.team.length > 0)
                const allSelected = licenses.length > 0 && selectedLicenseIds.length === licenses.length
                const toggleSelectAll = (checked: boolean) => {
                  setSelectedLicenseIds(checked ? licenses.map((l) => l._id) : [])
                }
                const toggleOne = (id: string, checked: boolean) => {
                  setSelectedLicenseIds((prev) =>
                    checked ? (prev.includes(id) ? prev : [...prev, id]) : prev.filter((item) => item !== id)
                  )
                }
                const formatDuration = (license: any) =>
                  license.expiryUnit === 'lifetime' ? 'Lifetime' : `${license.expiryDuration} ${license.expiryUnit}`

                return (
                  <>
                    {/* Mobile & Tablet Card View (< lg) */}
                    <div className="lg:hidden">
                      <div className="flex items-center justify-between px-4 py-3 border-b border-white/[0.06] bg-white/[0.02]">
                        <label className="inline-flex items-center gap-2.5 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={allSelected}
                            onChange={(e) => toggleSelectAll(e.target.checked)}
                            className="w-4 h-4 rounded border-white/10 bg-black/40 text-indigo-600 accent-indigo-600 cursor-pointer"
                          />
                          <span className="text-xs font-bold uppercase tracking-wider text-slate-300">
                            Select all ({licenses.length})
                          </span>
                        </label>
                        {totalPages > 1 && (
                          <span className="text-[11px] font-semibold text-slate-400">
                            {currentPage}/{totalPages}
                          </span>
                        )}
                      </div>

                      <div className="divide-y divide-white/[0.06] md:divide-y-0 md:grid md:grid-cols-2 md:gap-3 md:p-4">
                        {licenses.map((license: any) => {
                          const isSelected = selectedLicenseIds.includes(license._id)
                          return (
                            <div
                              key={license._id}
                              className={`p-4 space-y-3 transition-colors md:rounded-2xl md:border md:border-white/[0.07] md:bg-black/25 ${
                                isSelected ? 'bg-indigo-500/[0.08] md:border-indigo-500/35' : ''
                              }`}
                            >
                              <div className="flex items-start justify-between gap-2">
                                <div className="flex items-center gap-2.5 min-w-0 flex-1">
                                  <input
                                    type="checkbox"
                                    checked={isSelected}
                                    onChange={(e) => toggleOne(license._id, e.target.checked)}
                                    aria-label={`Select license ${license.key}`}
                                    className="w-4 h-4 shrink-0 rounded border-white/10 bg-black/40 text-indigo-600 accent-indigo-600 cursor-pointer"
                                  />
                                  <div className="min-w-0 flex-1 space-y-1.5">
                                    <div className="flex items-center gap-1.5 min-w-0">
                                      <code className="font-mono text-xs text-slate-100 bg-white/[0.04] border border-white/[0.06] px-2 py-0.5 rounded truncate block max-w-full">
                                        {license.key}
                                      </code>
                                      <button
                                        type="button"
                                        onClick={() => copyKey(license.key)}
                                        aria-label={`Copy ${license.key}`}
                                        className="p-1 text-slate-400 hover:text-indigo-400 transition-colors shrink-0"
                                      >
                                        <DocumentDuplicateIcon className="w-4 h-4" />
                                      </button>
                                    </div>
                                    <div>{getStatusBadge(license)}</div>
                                  </div>
                                </div>

                                <LicenseMenu
                                  license={license}
                                  onCopy={copyKey}
                                  onEdit={openEditModal}
                                  onPause={pauseLicense}
                                  onRevoke={revokeLicense}
                                  onBlacklist={openBlacklistModal}
                                  onDelete={deleteLicense}
                                />
                              </div>

                              <div className="grid grid-cols-2 gap-x-3 gap-y-2.5 rounded-xl border border-white/[0.06] bg-black/30 p-3 text-xs">
                                <div className="min-w-0">
                                  <p className="text-[10px] font-bold uppercase tracking-wider text-slate-500 mb-0.5">Duration</p>
                                  <p className="font-semibold text-slate-200 truncate">{formatDuration(license)}</p>
                                </div>

                                <div className="min-w-0">
                                  <p className="text-[10px] font-bold uppercase tracking-wider text-slate-500 mb-0.5">Used By</p>
                                  <p className="font-semibold text-slate-200 truncate">{license.usedBy?.username || '—'}</p>
                                </div>

                                <div className="min-w-0">
                                  <p className="text-[10px] font-bold uppercase tracking-wider text-slate-500 mb-0.5">Note</p>
                                  <p className="text-slate-300 truncate">{license.note || '—'}</p>
                                </div>

                                <div className="min-w-0">
                                  <p className="text-[10px] font-bold uppercase tracking-wider text-slate-500 mb-0.5">Created</p>
                                  <p className="text-[11px] font-medium text-slate-300 truncate">
                                    {formatToDDMMYYYY(license.createdAt, 'N/A', true)}
                                  </p>
                                </div>

                                {showCreatedBy && (
                                  <div className="col-span-2 pt-1 border-t border-white/[0.05] flex items-center justify-between">
                                    <span className="text-[10px] font-bold uppercase tracking-wider text-slate-500">Created By</span>
                                    <span className="inline-flex items-center px-2 py-0.5 rounded bg-indigo-500/10 border border-indigo-500/25 text-[10px] font-bold text-indigo-300 uppercase tracking-wider">
                                      {getCreatorDisplay(license.createdBy, selectedApp?.userId)}
                                    </span>
                                  </div>
                                )}
                              </div>
                            </div>
                          )
                        })}
                      </div>
                    </div>

                    {/* Desktop Table View (>= lg) */}
                    <div className="hidden lg:block overflow-x-auto">
                      <table className="w-full text-left border-collapse">
                        <thead>
                          <tr className="border-b border-white/[0.06] bg-white/[0.01]">
                            <th className="px-5 py-4 w-12">
                              <input
                                type="checkbox"
                                checked={allSelected}
                                onChange={(e) => toggleSelectAll(e.target.checked)}
                                className="w-4 h-4 rounded border-white/10 bg-black/40 text-indigo-600 accent-indigo-600 focus:ring-0 focus:ring-offset-0 cursor-pointer"
                              />
                            </th>
                            <th className="px-5 py-4 text-xs font-bold uppercase tracking-wider text-slate-400">License Key</th>
                            <th className="px-5 py-4 text-xs font-bold uppercase tracking-wider text-slate-400">Status</th>
                            <th className="px-5 py-4 text-xs font-bold uppercase tracking-wider text-slate-400">Expiry</th>
                            <th className="px-5 py-4 text-xs font-bold uppercase tracking-wider text-slate-400">Used By</th>
                            <th className="px-5 py-4 text-xs font-bold uppercase tracking-wider text-slate-400">Note</th>
                            {showCreatedBy && (
                              <th className="px-5 py-4 text-xs font-bold uppercase tracking-wider text-slate-400">Created By</th>
                            )}
                            <th className="px-5 py-4 text-xs font-bold uppercase tracking-wider text-slate-400">Created</th>
                            <th className="px-5 py-4" />
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-white/[0.04]">
                          {licenses.map((license: any) => (
                            <tr key={license._id} className={`hover:bg-white/[0.02] transition-colors ${selectedLicenseIds.includes(license._id) ? 'bg-indigo-500/5' : ''}`}>
                              <td className="px-5 py-4 w-12">
                                <input
                                  type="checkbox"
                                  checked={selectedLicenseIds.includes(license._id)}
                                  onChange={(e) => toggleOne(license._id, e.target.checked)}
                                  className="w-4 h-4 rounded border-white/10 bg-black/40 text-indigo-600 accent-indigo-600 focus:ring-0 focus:ring-offset-0 cursor-pointer"
                                />
                              </td>
                              <td className="px-5 py-4">
                                <div className="flex items-center gap-2.5">
                                  <code className="font-mono text-xs text-slate-200 bg-white/[0.04] border border-white/[0.06] px-2 py-0.5 rounded truncate max-w-[200px]">{license.key}</code>
                                  <button onClick={() => copyKey(license.key)} className="text-slate-500 hover:text-indigo-400 transition-colors flex-shrink-0">
                                    <DocumentDuplicateIcon className="w-3.5 h-3.5" />
                                  </button>
                                </div>
                              </td>
                              <td className="px-5 py-4">{getStatusBadge(license)}</td>
                              <td className="px-5 py-4 text-xs font-semibold text-slate-300">{formatDuration(license)}</td>
                              <td className="px-5 py-4 text-xs font-semibold text-slate-300">
                                {license.usedBy?.username || '—'}
                              </td>
                              <td className="px-5 py-4 text-xs font-medium text-slate-400">{license.note || '—'}</td>
                              {showCreatedBy && (
                                <td className="px-5 py-4">
                                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-indigo-500/10 border border-indigo-500/25 text-xs font-bold text-indigo-300 uppercase tracking-wider">
                                    {getCreatorDisplay(license.createdBy, selectedApp?.userId)}
                                  </span>
                                </td>
                              )}
                              <td className="px-5 py-4 text-xs font-semibold text-slate-300">
                                {formatToDDMMYYYY(license.createdAt, 'N/A', true)}
                              </td>
                              <td className="px-5 py-4 text-right">
                                <LicenseMenu
                                  license={license}
                                  onCopy={copyKey}
                                  onEdit={openEditModal}
                                  onPause={pauseLicense}
                                  onRevoke={revokeLicense}
                                  onBlacklist={openBlacklistModal}
                                  onDelete={deleteLicense}
                                />
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </>
                )
              })()}

              {/* Pagination Controls */}
              {totalPages > 1 && (
                <div className="flex flex-wrap items-center justify-between gap-2 px-3 sm:px-4 py-3 border-t border-dark-border">
                  <div className="flex items-center gap-2">
                    <p className="text-xs text-gray-400">
                      Showing <span className="text-white">{(currentPage - 1) * limit + 1}</span> to <span className="text-white">{Math.min(currentPage * limit, totalLicenses)}</span> of <span className="text-white">{totalLicenses}</span> keys
                    </p>
                  </div>
                  <div className="flex items-center gap-1">
                    <button
                      onClick={() => handlePageChange(currentPage - 1)}
                      disabled={currentPage === 1}
                      className="px-3 py-1.5 rounded-lg bg-dark-bg border border-dark-border text-xs font-medium hover:bg-dark-hover disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
                    >
                      Previous
                    </button>
                    {[...Array(totalPages)].map((_, i) => {
                      const page = i + 1;
                      if (page === 1 || page === totalPages || (page >= currentPage - 1 && page <= currentPage + 1)) {
                        return (
                          <button
                            key={page}
                            onClick={() => handlePageChange(page)}
                            className={`w-8 h-8 rounded-lg text-xs font-medium transition-colors ${
                              currentPage === page
                                ? 'bg-primary-600 text-white shadow-lg shadow-primary-900/20'
                                : 'bg-dark-bg border border-dark-border text-gray-400 hover:bg-dark-hover'
                            }`}
                          >
                            {page}
                          </button>
                        );
                      } else if (page === currentPage - 2 || page === currentPage + 2) {
                        return <span key={page} className="px-1 text-gray-600">...</span>;
                      }
                      return null;
                    })}
                    <button
                      onClick={() => handlePageChange(currentPage + 1)}
                      disabled={currentPage === totalPages}
                      className="px-3 py-1.5 rounded-lg bg-dark-bg border border-dark-border text-xs font-medium hover:bg-dark-hover disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
                    >
                      Next
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Bulk Controls Panel (outside blur/overflow card so fixed stays pinned to viewport) */}
          {selectedLicenseIds.length > 0 && (
            <div className="fixed bottom-3 sm:bottom-5 left-1/2 -translate-x-1/2 lg:left-[calc(50%+145px)] w-[calc(100%-1.5rem)] sm:w-[calc(100%-2rem)] max-w-4xl z-[999]">
              <div className="bg-[#101018]/95 backdrop-blur-xl border border-primary-500/30 px-3.5 py-3 sm:px-5 sm:py-3.5 rounded-2xl shadow-2xl flex flex-col sm:flex-row sm:flex-wrap sm:items-center sm:justify-between gap-2.5 sm:gap-3 max-h-[45vh] overflow-y-auto">
                <div className="flex items-center justify-between sm:justify-start gap-3">
                  <div className="text-xs sm:text-sm font-semibold text-gray-300">
                    Selected: <span className="text-primary-400 font-mono">{selectedLicenseIds.length}</span> keys
                  </div>
                  <button
                    onClick={() => setSelectedLicenseIds([])}
                    className="sm:hidden text-[11px] font-bold text-gray-300 hover:text-white px-2.5 py-1 rounded-lg bg-white/5 border border-white/10"
                  >
                    Cancel
                  </button>
                </div>
                <div className="grid grid-cols-3 sm:flex sm:flex-wrap items-center gap-1.5 sm:gap-2 w-full sm:w-auto">
                  <button
                    onClick={handleBulkCopyKeys}
                    className="px-2 sm:px-3.5 py-2 bg-indigo-500/10 hover:bg-indigo-500/20 border border-indigo-500/20 text-indigo-400 text-[11px] sm:text-xs font-bold rounded-xl transition-all flex items-center justify-center gap-1 whitespace-nowrap"
                  >
                    📋 Copy Keys
                  </button>
                  <button
                    onClick={() => handleBulkAction('revoke')}
                    className="px-2 sm:px-3.5 py-2 bg-yellow-500/10 hover:bg-yellow-500/20 border border-yellow-500/20 text-yellow-400 text-[11px] sm:text-xs font-bold rounded-xl transition-all flex items-center justify-center gap-1 whitespace-nowrap"
                  >
                    🚫 Revoke
                  </button>
                  <button
                    onClick={() => handleBulkAction('unrevoke')}
                    className="px-2 sm:px-3.5 py-2 bg-green-500/10 hover:bg-green-500/20 border border-green-500/20 text-green-400 text-[11px] sm:text-xs font-bold rounded-xl transition-all flex items-center justify-center gap-1 whitespace-nowrap"
                  >
                    ✅ Unrevoke
                  </button>
                  <button
                    onClick={() => handleBulkAction('pause')}
                    className="px-2 sm:px-3.5 py-2 bg-purple-500/10 hover:bg-purple-500/20 border border-purple-500/20 text-purple-400 text-[11px] sm:text-xs font-bold rounded-xl transition-all flex items-center justify-center gap-1 whitespace-nowrap"
                  >
                    ⏸️ Pause
                  </button>
                  <button
                    onClick={() => handleBulkAction('unpause')}
                    className="px-2 sm:px-3.5 py-2 bg-blue-500/10 hover:bg-blue-500/20 border border-blue-500/20 text-blue-400 text-[11px] sm:text-xs font-bold rounded-xl transition-all flex items-center justify-center gap-1 whitespace-nowrap"
                  >
                    ▶️ Play
                  </button>
                  <button
                    onClick={() => handleBulkAction('delete')}
                    className="px-2 sm:px-3.5 py-2 bg-red-500/10 hover:bg-red-500/20 border border-red-500/20 text-red-400 text-[11px] sm:text-xs font-bold rounded-xl transition-all flex items-center justify-center gap-1 whitespace-nowrap"
                  >
                    🗑️ Delete
                  </button>
                </div>
                <button
                  onClick={() => setSelectedLicenseIds([])}
                  className="hidden sm:inline-block text-xs font-bold text-gray-500 hover:text-gray-300 transition-colors"
                >
                  Cancel
                </button>
              </div>
            </div>
          )}
        </>
      )}

      {/* ── Generate Modal ────────────────────────────────────────────── */}
      {showGenerateModal && (
        <div className="fixed inset-0 bg-black/80 backdrop-blur-md flex items-center justify-center p-4 z-50">
          <div className="modal-card max-w-md w-full">
            <div className="flex justify-between items-center mb-4">
              <h2 className="text-xl font-bold">Generate Licenses</h2>
              <button onClick={() => setShowGenerateModal(false)} className="text-gray-400 hover:text-white"><XMarkIcon className="w-5 h-5" /></button>
            </div>
            <div className="space-y-4">
              <div>
                <label className="block text-sm font-medium mb-2">Amount <span className="text-red-400">*</span></label>
                <input type="number" value={form.count} onChange={(e) => setForm({ ...form, count: parseInt(e.target.value) })} className="input" min="1" max="100" />
              </div>
              <div>
                <label className="block text-sm font-medium mb-2">License Mask</label>
                <input type="text" value={form.mask} onChange={(e) => setForm({ ...form, mask: e.target.value })} className="input" placeholder="Enter mask pattern" />
                <p className="text-xs text-gray-500 mt-1">Use # for random characters. Leave empty for default format.</p>
                <div className="flex gap-4 mt-2">
                  <label className="flex items-center gap-2 text-sm cursor-pointer">
                    <input type="radio" checked={!form.uppercase} onChange={() => setForm({ ...form, uppercase: false })} /> Lowercase
                  </label>
                  <label className="flex items-center gap-2 text-sm cursor-pointer">
                    <input type="radio" checked={form.uppercase} onChange={() => setForm({ ...form, uppercase: true })} /> Uppercase
                  </label>
                </div>
              </div>
              <div>
                <label className="block text-sm font-medium mb-2">Subscription Level</label>
                <select value={form.subscriptionLevel} onChange={(e) => setForm({ ...form, subscriptionLevel: parseInt(e.target.value) })} className="input">
                  {[1,2,3,4,5].map(n => <option key={n} value={n}>{n} {n === 1 ? '(default)' : ''}</option>)}
                </select>
              </div>
              <div>
                <label className="block text-sm font-medium mb-2">Note</label>
                <input type="text" value={form.note} onChange={(e) => setForm({ ...form, note: e.target.value })} className="input" placeholder="Optional note" />
              </div>
              <div className="flex gap-4">
                <div className="flex-1">
                  <label className="block text-sm font-medium mb-2">Expiry Unit <span className="text-red-400">*</span></label>
                  <select value={form.expiryUnit} onChange={(e) => setForm({ ...form, expiryUnit: e.target.value })} className="input">
                    <option value="hours">Hours</option>
                    <option value="days">Days</option>
                    <option value="weeks">Weeks</option>
                    <option value="months">Months</option>
                    <option value="lifetime">Lifetime</option>
                  </select>
                </div>
                {form.expiryUnit !== 'lifetime' && (
                  <div className="flex-1">
                    <label className="block text-sm font-medium mb-2">Duration <span className="text-red-400">*</span></label>
                    <input type="number" value={form.expiryDuration} onChange={(e) => setForm({ ...form, expiryDuration: parseInt(e.target.value) })} className="input" min="1" />
                  </div>
                )}
              </div>
              <div className="flex gap-2 pt-2">
                <button onClick={() => setShowGenerateModal(false)} className="btn btn-secondary flex-1">Cancel</button>
                <button onClick={generateLicenses} className="btn btn-primary flex-1">Generate</button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ── Edit Modal ────────────────────────────────────────────────── */}
      {showEditModal && editTarget && (
        <div className="fixed inset-0 bg-black/80 backdrop-blur-md flex items-center justify-center p-4 z-50">
          <div className="modal-card max-w-md w-full">
            <div className="flex justify-between items-center mb-4">
              <h2 className="text-xl font-bold">Edit License</h2>
              <button onClick={() => setShowEditModal(false)} className="text-gray-400 hover:text-white"><XMarkIcon className="w-5 h-5" /></button>
            </div>
            <div className="space-y-4">
              <div>
                <label className="block text-sm font-medium mb-2">Note</label>
                <input type="text" value={editData.note} onChange={(e) => setEditData({ ...editData, note: e.target.value })} className="input" placeholder="Optional note" />
              </div>
              <div>
                <label className="block text-sm font-medium mb-2">Subscription Level</label>
                <select value={editData.subscriptionLevel} onChange={(e) => setEditData({ ...editData, subscriptionLevel: parseInt(e.target.value) })} className="input">
                  {[1,2,3,4,5].map(n => <option key={n} value={n}>{n}</option>)}
                </select>
              </div>
              <div className="flex gap-4">
                <div className="flex-1">
                  <label className="block text-sm font-medium mb-2">Expiry Unit</label>
                  <select value={editData.expiryUnit} onChange={(e) => setEditData({ ...editData, expiryUnit: e.target.value })} className="input">
                    <option value="hours">Hours</option>
                    <option value="days">Days</option>
                    <option value="weeks">Weeks</option>
                    <option value="months">Months</option>
                    <option value="lifetime">Lifetime</option>
                  </select>
                </div>
                {editData.expiryUnit !== 'lifetime' && (
                  <div className="flex-1">
                    <label className="block text-sm font-medium mb-2">Duration</label>
                    <input type="number" value={editData.expiryDuration} onChange={(e) => setEditData({ ...editData, expiryDuration: parseInt(e.target.value) })} className="input" min="1" />
                  </div>
                )}
              </div>
              <div className="flex gap-2 pt-2">
                <button onClick={() => setShowEditModal(false)} className="btn btn-secondary flex-1">Cancel</button>
                <button onClick={saveEdit} className="btn btn-primary flex-1">Save</button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ── Blacklist Modal ───────────────────────────────────────────── */}
      {showBlacklistModal && blacklistTarget && (
        <div className="fixed inset-0 bg-black/70 flex items-center justify-center p-4 z-50">
          <div className="w-full max-w-md bg-[#13131a] border border-dark-border rounded-2xl p-5 sm:p-6 max-h-[90vh] overflow-y-auto shadow-2xl">
            <div className="flex justify-between items-start mb-5">
              <div>
                <div className="flex items-center gap-2 mb-1">
                  <div className="w-6 h-6 rounded-full bg-red-500 flex items-center justify-center flex-shrink-0">
                    <span className="text-white text-xs font-bold">—</span>
                  </div>
                  <h2 className="text-xl font-bold text-red-400">Full Ban</h2>
                </div>
                <p className="text-sm text-gray-400 ml-8 font-mono text-xs">{blacklistTarget.key.slice(0, 20)}...</p>
              </div>
              <button onClick={() => setShowBlacklistModal(false)} className="text-gray-500 hover:text-white">
                <XMarkIcon className="w-5 h-5" />
              </button>
            </div>
            <div className="space-y-4">
              <div>
                <label className="block text-sm font-semibold mb-2">
                  Ban Reason <span className="text-gray-500 font-normal">(internal)</span>
                </label>
                <input
                  type="text"
                  value={blacklistReason}
                  onChange={(e) => setBlacklistReason(e.target.value)}
                  className="w-full px-4 py-3 bg-dark-bg border border-dark-border rounded-xl text-white placeholder-gray-600 text-sm focus:outline-none focus:border-red-500/50 transition-all"
                  placeholder="Reason for banning..."
                />
              </div>
              <div className="flex items-start gap-2 px-4 py-3 bg-red-500/10 border border-red-500/20 rounded-xl">
                <span className="text-yellow-400 text-sm flex-shrink-0">⚠️</span>
                <p className="text-xs text-red-300 leading-relaxed">
                  Ban this license and the user created by it. It can never be used again, even after PC reset.
                </p>
              </div>
              <div className="flex gap-3 pt-1">
                <button onClick={() => setShowBlacklistModal(false)} className="flex-1 py-3 px-4 bg-dark-bg hover:bg-dark-hover border border-dark-border rounded-xl text-sm font-semibold text-gray-300 transition-all">
                  Cancel
                </button>
                <button onClick={executeBlacklist} className="flex-1 py-3 px-4 bg-red-600 hover:bg-red-500 rounded-xl text-sm font-semibold text-white transition-all flex items-center justify-center gap-2">
                  <div className="w-4 h-4 rounded-full bg-white/20 flex items-center justify-center">
                    <span className="text-xs font-bold">—</span>
                  </div>
                  Ban License
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
      {/* ── Custom Confirmation Modal ────────────────────────────────────── */}
      {confirmModal.show && (
        <div className="fixed inset-0 bg-black/60 backdrop-blur-sm flex items-center justify-center p-4 z-[9999] animate-in fade-in duration-200">
          <div className="w-full max-w-sm bg-[#13131a] border border-white/5 rounded-2xl sm:rounded-3xl p-5 sm:p-6 max-h-[90vh] overflow-y-auto shadow-2xl animate-in zoom-in-95 duration-200">
            <div className="flex flex-col items-center text-center">
              <div className={`w-14 h-14 rounded-2xl flex items-center justify-center mb-4 ${
                confirmModal.type === 'danger' ? 'bg-red-500/20 text-red-400' :
                confirmModal.type === 'warning' ? 'bg-yellow-500/20 text-yellow-400' :
                'bg-blue-500/20 text-blue-400'
              }`}>
                {confirmModal.type === 'danger' ? '🗑️' : confirmModal.type === 'warning' ? '⚠️' : '🔄'}
              </div>
              
              <h3 className="text-xl font-bold text-white mb-2">{confirmModal.title}</h3>
              <p className="text-sm text-gray-400 mb-8 leading-relaxed">
                {confirmModal.message}
              </p>

              <div className="flex gap-3 w-full">
                <button
                  onClick={() => setConfirmModal(prev => ({ ...prev, show: false }))}
                  className="flex-1 px-4 py-3 bg-white/5 hover:bg-white/10 text-gray-300 rounded-2xl text-sm font-bold transition-all"
                >
                  Cancel
                </button>
                <button
                  onClick={confirmModal.onConfirm}
                  className={`flex-1 px-4 py-3 rounded-2xl text-sm font-bold text-white transition-all shadow-lg ${
                    confirmModal.type === 'danger' ? 'bg-red-600 hover:bg-red-500 shadow-red-900/20' :
                    confirmModal.type === 'warning' ? 'bg-yellow-600 hover:bg-yellow-500 shadow-yellow-900/20' :
                    'bg-indigo-600 hover:bg-indigo-500 shadow-indigo-900/20'
                  }`}
                >
                  {confirmModal.confirmText}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
