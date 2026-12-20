'use client'

import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import api from '@/lib/api'
import { useAppStore } from '@/lib/store'
import toast from 'react-hot-toast'
import {
  PlusIcon,
  XMarkIcon,
  EllipsisVerticalIcon,
  DocumentDuplicateIcon,
  MagnifyingGlassIcon,
  CheckIcon,
  ClockIcon,
} from '@heroicons/react/24/outline'

// ── 3-dot dropdown per license row (portaled to body so overflow/blur never clips it) ─
function LicenseMenu({ license, onEdit, onPause, onResetHwid, onForceClose, onRevoke, onBlacklist, onDelete, onCopy }: any) {
  const [open, setOpen] = useState(false)
  const [menuPos, setMenuPos] = useState<{ top?: number; bottom?: number; right: number; maxHeight: number }>({
    top: 0,
    right: 12,
    maxHeight: 360,
  })
  const ref = useRef<HTMLDivElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    const handlePointerDown = (e: MouseEvent) => {
      const target = e.target as Node
      if (ref.current?.contains(target) || menuRef.current?.contains(target)) return
      setOpen(false)
    }
    const handleScroll = (e: Event) => {
      if (menuRef.current && menuRef.current.contains(e.target as Node)) return
      setOpen(false)
    }
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false)
    }
    const handleResize = () => setOpen(false)
    document.addEventListener('mousedown', handlePointerDown)
    window.addEventListener('scroll', handleScroll, true)
    window.addEventListener('keydown', handleKeyDown)
    window.addEventListener('resize', handleResize)
    return () => {
      document.removeEventListener('mousedown', handlePointerDown)
      window.removeEventListener('scroll', handleScroll, true)
      window.removeEventListener('keydown', handleKeyDown)
      window.removeEventListener('resize', handleResize)
    }
  }, [open])

  const toggleMenu = () => {
    if (!open && ref.current) {
      const rect = ref.current.getBoundingClientRect()
      const padding = 12
      const spaceBelow = Math.max(window.innerHeight - rect.bottom - padding, 0)
      const spaceAbove = Math.max(rect.top - padding, 0)
      const estimatedHeight = license.usedBy ? 340 : 260
      const openUp = spaceBelow < estimatedHeight && spaceAbove > spaceBelow
      if (openUp) {
        setMenuPos({
          bottom: Math.max(window.innerHeight - rect.top + 4, padding),
          right: Math.max(window.innerWidth - rect.right, padding),
          maxHeight: Math.max(spaceAbove - 4, 140),
        })
      } else {
        setMenuPos({
          top: Math.max(rect.bottom + 4, padding),
          right: Math.max(window.innerWidth - rect.right, padding),
          maxHeight: Math.max(spaceBelow - 4, 140),
        })
      }
    }
    setOpen((prev) => !prev)
  }

  return (
    <div className="relative" ref={ref}>
      <button
        type="button"
        onClick={toggleMenu}
        aria-label={`Actions for license ${license.key}`}
        aria-expanded={open}
        aria-haspopup="menu"
        className="p-2 rounded-lg hover:bg-dark-hover text-gray-400 hover:text-white transition-colors"
      >
        <EllipsisVerticalIcon className="w-5 h-5" />
      </button>

      {open && typeof document !== 'undefined' && createPortal(
        <div
          ref={menuRef}
          role="menu"
          className={`fixed w-48 overflow-y-auto bg-[#1a1a24] border border-white/15 rounded-xl shadow-[0_24px_60px_rgba(0,0,0,0.85)] z-[9999] py-1 ${menuPos.bottom !== undefined ? 'animate-menu-in-up' : 'animate-menu-in'}`}
          style={{
            top: menuPos.top,
            bottom: menuPos.bottom,
            right: menuPos.right,
            maxHeight: menuPos.maxHeight,
          }}
        >
          <button type="button" role="menuitem" onClick={() => { setOpen(false); onCopy(license.key) }} className="w-full text-left px-4 py-2.5 text-sm text-gray-200 hover:bg-dark-hover transition-colors flex items-center gap-2">
            <span>📋</span> Copy Key
          </button>
          <button type="button" role="menuitem" onClick={() => { setOpen(false); onEdit(license) }} className="w-full text-left px-4 py-2.5 text-sm text-gray-200 hover:bg-dark-hover transition-colors flex items-center gap-2">
            <span>✏️</span> Edit
          </button>
          <button type="button" role="menuitem" onClick={() => { setOpen(false); onPause(license) }} className="w-full text-left px-4 py-2.5 text-sm text-yellow-400 hover:bg-yellow-500/10 transition-colors flex items-center gap-2">
            <span>{license.paused ? '▶️' : '⏸️'}</span> {license.paused ? 'Unpause' : 'Pause'}
          </button>
          {license.usedBy && (
            <>
              <button type="button" role="menuitem" onClick={() => { setOpen(false); onResetHwid(license._id) }} className="w-full text-left px-4 py-2.5 text-sm text-sky-400 hover:bg-sky-500/10 transition-colors flex items-center gap-2">
                <span>🔄</span> Reset HWID
              </button>
              <button type="button" role="menuitem" onClick={() => { setOpen(false); onForceClose(license._id) }} className="w-full text-left px-4 py-2.5 text-sm text-rose-400 hover:bg-rose-500/10 transition-colors flex items-center gap-2">
                <span>💥</span> Crash it
              </button>
            </>
          )}
          {!license.revoked ? (
            <button type="button" role="menuitem" onClick={() => { setOpen(false); onRevoke(license._id) }} className="w-full text-left px-4 py-2.5 text-sm text-orange-400 hover:bg-orange-500/10 transition-colors flex items-center gap-2">
              <span>🚫</span> Ban
            </button>
          ) : (
            <button type="button" role="menuitem" onClick={() => { setOpen(false); onRevoke(license._id, true) }} className="w-full text-left px-4 py-2.5 text-sm text-green-400 hover:bg-green-500/10 transition-colors flex items-center gap-2">
              <span>✅</span> Unban
            </button>
          )}
          <button type="button" role="menuitem" onClick={() => { setOpen(false); onBlacklist(license) }} className="w-full text-left px-4 py-2.5 text-sm text-red-400 hover:bg-red-500/10 transition-colors flex items-center gap-2">
            <span>⛔</span> Full Ban
          </button>
          <button type="button" role="menuitem" onClick={() => { setOpen(false); onDelete(license._id) }} className="w-full text-left px-4 py-2.5 text-sm text-red-500 hover:bg-red-500/10 transition-colors flex items-center gap-2">
            <span>🗑️</span> Delete
          </button>
        </div>,
        document.body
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
  const [limit, setLimit] = useState(20)
  const [searchTerm, setSearchTerm] = useState('')
  const [statusFilter, setStatusFilter] = useState<'all' | 'available' | 'used' | 'paused' | 'revoked' | 'blacklisted'>('all')

  // Generate modal
  const [showGenerateModal, setShowGenerateModal] = useState(false)
  const [generating, setGenerating] = useState(false)
  const [generatedKeysModal, setGeneratedKeysModal] = useState<string[]>([])
  const [form, setForm] = useState({
    count: '1', mask: '',
    subscriptionLevel: 1, note: '', discord: '',
    expiryUnit: 'days', expiryDuration: '30'
  })

  // Extend time modal
  const [showExtendModal, setShowExtendModal] = useState(false)
  const [extendDays, setExtendDays] = useState('7')
  const [extendHours, setExtendHours] = useState('0')
  const [extendMakeLifetime, setExtendMakeLifetime] = useState(false)

  // Edit modal
  const [showEditModal, setShowEditModal] = useState(false)
  const [savingEdit, setSavingEdit] = useState(false)
  const [editTarget, setEditTarget] = useState<any>(null)
  const [editData, setEditData] = useState({ note: '', discord: '', subscriptionLevel: 1, expiryUnit: 'days', expiryDuration: '30' })

  // Blacklist modal
  const [showBlacklistModal, setShowBlacklistModal] = useState(false)
  const [blacklisting, setBlacklisting] = useState(false)
  const [blacklistTarget, setBlacklistTarget] = useState<any>(null)
  const [blacklistReason, setBlacklistReason] = useState('')

  // Custom Confirm Modal
  const [confirming, setConfirming] = useState(false)
  const [confirmModal, setConfirmModal] = useState({
    show: false,
    title: '',
    message: '',
    onConfirm: async () => {},
    type: 'danger' as 'danger' | 'warning' | 'info',
    confirmText: 'Confirm'
  })

  const [selectedLicenseIds, setSelectedLicenseIds] = useState<string[]>([])
  const [selectAllMatching, setSelectAllMatching] = useState(false)
  const effectiveSelectedCount = selectAllMatching ? totalLicenses : selectedLicenseIds.length
  const latestReqIdRef = useRef(0)

  useEffect(() => {
    setSelectedLicenseIds([])
    setSelectAllMatching(false)
  }, [selectedApp?._id])

  useEffect(() => {
    if (!selectedApp?._id) return
    const delay = searchTerm.trim() ? 250 : 0
    const timer = setTimeout(() => {
      setCurrentPage(1)
      setSelectAllMatching(false)
      loadLicenses(1, searchTerm, statusFilter, limit)
    }, delay)
    return () => clearTimeout(timer)
  }, [selectedApp?._id, searchTerm, statusFilter, limit])

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      if (confirmModal.show && !confirming) setConfirmModal((p) => ({ ...p, show: false }))
      else if (showBlacklistModal && !blacklisting) setShowBlacklistModal(false)
      else if (showEditModal && !savingEdit) setShowEditModal(false)
      else if (showGenerateModal && !generating) setShowGenerateModal(false)
      else if (showExtendModal) setShowExtendModal(false)
      else if (generatedKeysModal.length > 0) setGeneratedKeysModal([])
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [confirmModal.show, confirming, showBlacklistModal, blacklisting, showEditModal, savingEdit, showGenerateModal, generating, showExtendModal, generatedKeysModal.length])

  const loadLicenses = async (
    page = currentPage,
    search = searchTerm,
    status = statusFilter,
    pageLimit = limit
  ) => {
    if (!selectedApp?._id) return
    const reqId = ++latestReqIdRef.current
    setLoading(true)
    try {
      const res = await api.get(
        `/licenses/application/${selectedApp._id}?page=${page}&limit=${pageLimit}&search=${encodeURIComponent(search)}&status=${status}`
      )
      if (reqId !== latestReqIdRef.current) return
      const rows = res.data.licenses || []
      const pages = Math.max(res.data.pagination?.pages || 1, 1)
      const total = res.data.pagination?.total || 0
      if (rows.length === 0 && page > 1 && total > 0) {
        const targetPage = Math.min(page - 1, pages)
        setCurrentPage(targetPage)
        loadLicenses(targetPage, search, status, pageLimit)
        return
      }
      setLicenses(rows)
      setTotalPages(pages)
      setTotalLicenses(total)
      setSelectedLicenseIds([])
      setSelectAllMatching(false)
    } catch (e: any) {
      if (reqId === latestReqIdRef.current) {
        toast.error(e.response?.data?.error || 'Failed to load licenses')
      }
    } finally {
      if (reqId === latestReqIdRef.current) setLoading(false)
    }
  }

  const handlePageChange = (newPage: number) => {
    if (newPage < 1 || newPage > totalPages) return
    setCurrentPage(newPage)
    loadLicenses(newPage, searchTerm, statusFilter, limit)
  }

  const handleBulkAction = async (
    action: 'revoke' | 'unrevoke' | 'pause' | 'unpause' | 'delete' | 'reset-hwid' | 'force-close' | 'extend-time',
    payload: any = {}
  ) => {
    if (effectiveSelectedCount === 0) return toast.error('No licenses selected')

    const execute = async () => {
      try {
        await api.post('/licenses/bulk-action', {
          licenseIds: selectAllMatching ? [] : selectedLicenseIds,
          selectAllMatching,
          search: searchTerm,
          status: statusFilter,
          action,
          payload,
          applicationId: selectedApp._id
        })
        toast.success(`Bulk action '${action}' completed on ${effectiveSelectedCount} license(s).`)
        setSelectedLicenseIds([])
        setSelectAllMatching(false)
        loadLicenses(currentPage, searchTerm, statusFilter, limit)
      } catch (e: any) {
        toast.error(e.response?.data?.error || 'Bulk action failed')
      }
      setConfirmModal(prev => ({ ...prev, show: false }))
    }

    if (action === 'delete') {
      setConfirmModal({
        show: true,
        title: 'Bulk Delete Keys?',
        message: `Are you sure you want to permanently delete all ${effectiveSelectedCount} selected license keys? The users created by these keys will also be deleted. This is irreversible!`,
        type: 'danger',
        confirmText: 'Delete Selected',
        onConfirm: execute
      })
    } else if (action === 'revoke') {
      setConfirmModal({
        show: true,
        title: 'Bulk Ban/Revoke Keys?',
        message: `Are you sure you want to revoke all ${effectiveSelectedCount} selected license keys? The users created by these keys will also be banned.`,
        type: 'warning',
        confirmText: 'Revoke Selected',
        onConfirm: execute
      })
    } else if (action === 'reset-hwid') {
      setConfirmModal({
        show: true,
        title: `Reset HWID for ${effectiveSelectedCount} License(s)?`,
        message: 'Clears the bound Hardware ID and disconnects active sessions for linked users.',
        type: 'info',
        confirmText: 'Reset HWIDs',
        onConfirm: execute
      })
    } else if (action === 'force-close') {
      setConfirmModal({
        show: true,
        title: `Crash Active Apps (${effectiveSelectedCount})?`,
        message: 'Sends a force-close command to any online client linked to the selected keys.',
        type: 'danger',
        confirmText: 'Crash Selected',
        onConfirm: execute
      })
    } else {
      execute()
    }
  }

  const handleBulkCopyKeys = async () => {
    if (effectiveSelectedCount === 0) return toast.error('No licenses selected')
    try {
      let keysToCopy: string[] = []
      if (selectAllMatching && selectedApp?._id) {
        let page = 1
        let pages = 1
        while (page <= pages && page <= 10) {
          const res = await api.get(
            `/licenses/application/${selectedApp._id}?page=${page}&limit=100&search=${encodeURIComponent(searchTerm)}&status=${statusFilter}`
          )
          const rows = res.data?.licenses || []
          keysToCopy.push(...rows.map((l: any) => l.key).filter(Boolean))
          pages = res.data?.pagination?.pages || 1
          page++
        }
      } else {
        keysToCopy = licenses
          .filter(l => selectedLicenseIds.includes(l._id))
          .map(l => l.key)
          .filter(Boolean)
      }
      if (keysToCopy.length === 0) return toast.error('No keys found to copy')
      await navigator.clipboard.writeText(keysToCopy.join('\n'))
      toast.success(`Copied ${keysToCopy.length} key(s) to clipboard!`)
    } catch {
      toast.error('Failed to copy keys')
    }
  }

  const generateLicenses = async () => {
    if (!selectedApp?._id || generating) return
    const parsedCount = parseInt(form.count, 10)
    if (!Number.isFinite(parsedCount) || parsedCount < 1 || parsedCount > 10) {
      return toast.error('Enter Amount between 1 and 10 licenses')
    }
    const parsedDuration = parseInt(form.expiryDuration, 10)
    if (form.expiryUnit !== 'lifetime' && (!Number.isFinite(parsedDuration) || parsedDuration < 1)) {
      return toast.error('Enter a valid positive duration')
    }

    setGenerating(true)
    try {
      const res = await api.post('/licenses/generate', {
        applicationId: selectedApp._id,
        count: parsedCount,
        mask: form.mask.trim() || null,
        subscriptionLevel: form.subscriptionLevel,
        note: form.note.trim() || null,
        discord: form.discord.trim() || null,
        expiryUnit: form.expiryUnit,
        expiryDuration: form.expiryUnit !== 'lifetime' ? parsedDuration : null
      })
      const createdKeys = Array.isArray(res.data?.licenses)
        ? res.data.licenses.map((l: any) => l.key).filter(Boolean)
        : []
      toast.success(`${createdKeys.length || parsedCount} license(s) generated!`)
      setShowGenerateModal(false)
      setForm((prev) => ({ ...prev, count: '1', mask: '', note: '', discord: '' }))
      if (createdKeys.length > 0) {
        setGeneratedKeysModal(createdKeys)
      }
      loadLicenses(1, searchTerm, statusFilter, limit)
    } catch (e: any) {
      toast.error(e.response?.data?.error || 'Failed to generate')
    } finally {
      setGenerating(false)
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
      discord: license.discord || '',
      subscriptionLevel: license.subscriptionLevel || 1,
      expiryUnit: license.expiryUnit || 'days',
      expiryDuration: String(license.expiryDuration || 30)
    })
    setShowEditModal(true)
  }

  const saveEdit = async () => {
    if (!editTarget || savingEdit) return
    const parsedDur = parseInt(editData.expiryDuration, 10)
    if (editData.expiryUnit !== 'lifetime' && (!Number.isFinite(parsedDur) || parsedDur < 1)) {
      return toast.error('Enter a valid positive duration')
    }
    setSavingEdit(true)
    try {
      await api.patch(`/licenses/${editTarget._id}`, {
        ...editData,
        note: editData.note.trim(),
        discord: editData.discord.trim(),
        expiryDuration: editData.expiryUnit !== 'lifetime' ? parsedDur : null
      })
      toast.success('License updated!')
      setShowEditModal(false)
      loadLicenses(currentPage, searchTerm, statusFilter, limit)
    } catch (e: any) {
      toast.error(e.response?.data?.error || 'Failed to update')
    } finally {
      setSavingEdit(false)
    }
  }

  const resetLicenseHwid = async (id: string) => {
    setConfirmModal({
      show: true,
      title: 'Reset HWID?',
      message: 'Reset Hardware ID and disconnect active session for this license user?',
      type: 'info',
      confirmText: 'Reset Now',
      onConfirm: async () => {
        try {
          await api.post(`/licenses/${id}/reset-hwid`)
          toast.success('HWID reset for linked user')
          loadLicenses(currentPage, searchTerm, statusFilter, limit)
        } catch (e: any) { toast.error(e.response?.data?.error || 'Failed to reset HWID') }
        setConfirmModal(prev => ({ ...prev, show: false }))
      }
    })
  }

  const forceCloseLicenseUser = async (id: string) => {
    setConfirmModal({
      show: true,
      title: 'Crash Linked User App?',
      message: 'Send force-close command to the online client running under this license?',
      type: 'danger',
      confirmText: 'Crash It',
      onConfirm: async () => {
        try {
          await api.post(`/licenses/${id}/force-close`)
          toast.success('Crash command sent')
          loadLicenses(currentPage, searchTerm, statusFilter, limit)
        } catch (e: any) { toast.error(e.response?.data?.error || 'User is not online') }
        setConfirmModal(prev => ({ ...prev, show: false }))
      }
    })
  }

  const submitExtendTime = async () => {
    const days = parseInt(extendDays || '0', 10) || 0
    const hours = parseInt(extendHours || '0', 10) || 0
    if (!extendMakeLifetime && days <= 0 && hours <= 0) {
      return toast.error('Enter positive days/hours or select Lifetime')
    }
    setShowExtendModal(false)
    await handleBulkAction('extend-time', { days, hours, makeLifetime: extendMakeLifetime })
  }

  const formatFrozenRemaining = (remainingMs: number) => {
    if (!Number.isFinite(remainingMs) || remainingMs <= 0) return '0m left'
    const totalMinutes = Math.ceil(remainingMs / 60_000)
    const days = Math.floor(totalMinutes / (60 * 24))
    const hours = Math.floor((totalMinutes % (60 * 24)) / 60)
    const minutes = totalMinutes % 60
    const parts: string[] = []
    if (days > 0) parts.push(`${days}d`)
    if (hours > 0) parts.push(`${hours}h`)
    if (days === 0 && minutes > 0) parts.push(`${minutes}m`)
    return `${parts.join(' ') || '1m'} left`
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
    if (!blacklistTarget || blacklisting) return
    setBlacklisting(true)
    try {
      await api.post(`/licenses/${blacklistTarget._id}/blacklist`, { reason: blacklistReason })
      toast.success('License blacklisted!')
      setShowBlacklistModal(false)
      loadLicenses()
    } catch (e: any) {
      toast.error(e.response?.data?.error || 'Failed to blacklist')
    } finally {
      setBlacklisting(false)
    }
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
      <div className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between mb-6">
        <div>
          <h1 className="text-2xl sm:text-3xl font-black text-white tracking-tight">Licenses</h1>
          {selectedApp?._id && (
            <p className="text-xs font-semibold text-slate-400 mt-1">
              Managing <span className="text-indigo-300 font-bold">{selectedApp.name}</span> • {totalLicenses} license(s)
            </p>
          )}
        </div>

        {selectedApp?._id && (
          <div className="flex flex-col sm:flex-row sm:flex-wrap sm:items-center gap-2.5 sm:gap-3 w-full lg:w-auto">
            {/* Search input */}
            <div className="relative group w-full sm:w-72">
              <div className="absolute inset-y-0 left-3 flex items-center pointer-events-none text-gray-500 group-focus-within:text-indigo-400 transition-colors">
                <MagnifyingGlassIcon className="w-4 h-4" />
              </div>
              <input
                type="text"
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                placeholder="Search key, user, Discord, note"
                className="w-full pl-10 pr-8 py-2.5 bg-black/45 border border-white/10 rounded-xl text-sm focus:outline-none focus:border-indigo-500/50 transition-all placeholder-gray-500 text-white"
              />
              {searchTerm && (
                <button
                  type="button"
                  onClick={() => setSearchTerm('')}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-500 hover:text-white"
                >
                  <XMarkIcon className="w-4 h-4" />
                </button>
              )}
            </div>

            <div className="grid grid-cols-2 sm:flex sm:items-center gap-2 sm:gap-3 w-full sm:w-auto">
              <select
                value={limit}
                onChange={(e) => setLimit(Number(e.target.value))}
                aria-label="Licenses per page"
                className="h-10 w-full sm:w-auto px-3 bg-black/45 border border-white/10 rounded-xl text-xs font-bold text-slate-300 focus:outline-none focus:border-indigo-500/50"
              >
                <option value={10} className="bg-[#0d0e16]">10 / page</option>
                <option value={20} className="bg-[#0d0e16]">20 / page</option>
                <option value={50} className="bg-[#0d0e16]">50 / page</option>
                <option value={100} className="bg-[#0d0e16]">100 / page</option>
              </select>

              <button
                onClick={() => setShowGenerateModal(true)}
                className="h-10 px-4 sm:px-5 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-xs font-bold uppercase tracking-wider text-white shadow-[0_0_15px_rgba(99,102,241,0.2)] hover:shadow-[0_0_20px_rgba(99,102,241,0.35)] hover:-translate-y-0.5 active:scale-95 transition-all duration-150 flex items-center justify-center gap-2 disabled:opacity-50 whitespace-nowrap"
                disabled={!selectedApp?._id}
              >
                <PlusIcon className="w-4 h-4 shrink-0" /> Generate Licenses
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Status Quick Filter Bar */}
      {selectedApp?._id && applications.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
          <div className="flex flex-wrap items-center gap-1.5">
            {([
              { id: 'all', label: 'All Keys' },
              { id: 'available', label: 'Available' },
              { id: 'used', label: 'Used' },
              { id: 'paused', label: 'Paused' },
              { id: 'revoked', label: 'Revoked' },
              { id: 'blacklisted', label: 'Blacklisted' },
            ] as const).map((tab) => {
              const active = statusFilter === tab.id
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setStatusFilter(tab.id)}
                  className={`px-3 py-1.5 rounded-xl text-[11px] sm:text-xs font-bold uppercase tracking-wider border transition-all duration-150 active:scale-95 ${
                    active
                      ? 'bg-indigo-500/20 border-indigo-500/40 text-indigo-200 shadow-[0_0_15px_rgba(99,102,241,0.15)]'
                      : 'bg-white/[0.02] border-white/[0.06] text-slate-400 hover:text-white hover:bg-white/[0.05]'
                  }`}
                >
                  {tab.label}
                </button>
              )
            })}
          </div>

          {effectiveSelectedCount > 0 && (
            <div className="flex items-center gap-2 text-xs font-bold text-indigo-300 bg-indigo-500/10 border border-indigo-500/25 px-3 py-1.5 rounded-xl">
              <span>{effectiveSelectedCount} selected</span>
              <button
                type="button"
                onClick={() => { setSelectedLicenseIds([]); setSelectAllMatching(false) }}
                className="ml-1 text-slate-400 hover:text-white underline"
              >
                Clear
              </button>
            </div>
          )}
        </div>
      )}

      {applications.length === 0 ? (
        <div className="text-center py-12 text-gray-400">Create an application first</div>
      ) : (
        <>
          {/* Select-All-Across-Pages Banner */}
          {licenses.length > 0 && selectedLicenseIds.length === licenses.length && totalLicenses > licenses.length && (
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-indigo-500/30 bg-indigo-500/10 px-4 py-2.5 text-xs text-indigo-200">
              {selectAllMatching ? (
                <>
                  <span>All <strong className="text-white">{totalLicenses}</strong> matching licenses across all pages are selected.</span>
                  <button type="button" onClick={() => { setSelectedLicenseIds([]); setSelectAllMatching(false) }} className="font-bold text-indigo-300 hover:text-white underline">Clear selection</button>
                </>
              ) : (
                <>
                  <span>All <strong className="text-white">{licenses.length}</strong> licenses on this page are selected.</span>
                  <button type="button" onClick={() => setSelectAllMatching(true)} className="font-bold text-indigo-300 hover:text-white underline">Select all {totalLicenses} matching licenses</button>
                </>
              )}
            </div>
          )}

          {loading ? (
            <div className="flex justify-center py-12">
              <div className="animate-spin rounded-full h-10 w-10 border-t-2 border-b-2 border-indigo-500" />
            </div>
          ) : licenses.length === 0 ? (
            <div className="premium-card-indigo rounded-2xl text-center py-12 text-gray-400">
              {searchTerm || statusFilter !== 'all' ? 'No matching licenses found.' : 'No licenses yet. Generate your first one!'}
            </div>
          ) : (
            <div className={`premium-card-indigo rounded-2xl overflow-hidden p-0 relative ${effectiveSelectedCount > 0 ? 'mb-28 sm:mb-20' : ''}`}>
              {(() => {
                const showCreatedBy = !!(selectedApp?.team && selectedApp.team.length > 0)
                const allSelected = (licenses.length > 0 && selectedLicenseIds.length === licenses.length) || selectAllMatching
                const toggleSelectAll = (checked: boolean) => {
                  setSelectAllMatching(false)
                  setSelectedLicenseIds(checked ? licenses.map((l) => l._id) : [])
                }
                const toggleOne = (id: string, checked: boolean) => {
                  setSelectAllMatching(false)
                  setSelectedLicenseIds((prev) =>
                    checked ? (prev.includes(id) ? prev : [...prev, id]) : prev.filter((item) => item !== id)
                  )
                }
                const formatDuration = (license: any) => {
                  if (license.paused && license.usedBy?.paused && typeof license.usedBy?.pausedRemainingMs === 'number') {
                    return (
                      <span className="inline-flex items-center px-2 py-0.5 rounded-md bg-purple-500/10 border border-purple-500/20 text-purple-200">
                        Frozen · {formatFrozenRemaining(license.usedBy.pausedRemainingMs)}
                      </span>
                    )
                  }
                  if (license.used && license.expiryDate) {
                    return formatToDDMMYYYY(license.expiryDate, 'Lifetime', true)
                  }
                  return license.expiryUnit === 'lifetime' ? 'Lifetime' : `${license.expiryDuration} ${license.expiryUnit}`
                }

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
                          const isSelected = selectAllMatching || selectedLicenseIds.includes(license._id)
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
                                  onResetHwid={resetLicenseHwid}
                                  onForceClose={forceCloseLicenseUser}
                                  onRevoke={revokeLicense}
                                  onBlacklist={openBlacklistModal}
                                  onDelete={deleteLicense}
                                />
                              </div>

                              <div className="grid grid-cols-2 gap-x-3 gap-y-2.5 rounded-xl border border-white/[0.06] bg-black/30 p-3 text-xs">
                                <div className="min-w-0">
                                  <p className="text-[10px] font-bold uppercase tracking-wider text-slate-500 mb-0.5">Expiry</p>
                                  <div className="font-semibold text-slate-200 truncate">{formatDuration(license)}</div>
                                </div>

                                <div className="min-w-0">
                                  <p className="text-[10px] font-bold uppercase tracking-wider text-slate-500 mb-0.5">Used By</p>
                                  <p className="font-semibold text-slate-200 truncate">{license.usedBy?.username || '—'}</p>
                                </div>

                                <div className="min-w-0">
                                  <p className="text-[10px] font-bold uppercase tracking-wider text-slate-500 mb-0.5">Discord</p>
                                  <p className="text-indigo-300 font-medium truncate">{license.discord || '—'}</p>
                                </div>

                                <div className="min-w-0">
                                  <p className="text-[10px] font-bold uppercase tracking-wider text-slate-500 mb-0.5">Note</p>
                                  <p className="text-slate-300 truncate">{license.note || '—'}</p>
                                </div>

                                <div className="col-span-2 min-w-0 flex items-center justify-between pt-1 border-t border-white/[0.05]">
                                  <span className="text-[10px] font-bold uppercase tracking-wider text-slate-500">Created</span>
                                  <span className="text-[11px] font-medium text-slate-300 truncate">
                                    {formatToDDMMYYYY(license.createdAt, 'N/A', true)}
                                  </span>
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
                            <th className="px-5 py-4 text-xs font-bold uppercase tracking-wider text-slate-400">Discord</th>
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
                            <tr key={license._id} className={`hover:bg-white/[0.02] transition-colors ${selectAllMatching || selectedLicenseIds.includes(license._id) ? 'bg-indigo-500/5' : ''}`}>
                              <td className="px-5 py-4 w-12">
                                <input
                                  type="checkbox"
                                  checked={selectAllMatching || selectedLicenseIds.includes(license._id)}
                                  onChange={(e) => toggleOne(license._id, e.target.checked)}
                                  className="w-4 h-4 rounded border-white/10 bg-black/40 text-indigo-600 accent-indigo-600 focus:ring-0 focus:ring-offset-0 cursor-pointer"
                                />
                              </td>
                              <td className="px-5 py-4">
                                <div className="flex items-center gap-2.5">
                                  <code className="font-mono text-xs text-slate-200 bg-white/[0.04] border border-white/[0.06] px-2 py-0.5 rounded truncate max-w-[220px]">{license.key}</code>
                                  <button onClick={() => copyKey(license.key)} className="text-slate-500 hover:text-indigo-400 transition-colors flex-shrink-0">
                                    <DocumentDuplicateIcon className="w-3.5 h-3.5" />
                                  </button>
                                </div>
                              </td>
                              <td className="px-5 py-4">{getStatusBadge(license)}</td>
                              <td className="px-5 py-4 text-xs font-semibold text-slate-300 whitespace-nowrap">{formatDuration(license)}</td>
                              <td className="px-5 py-4 text-xs font-semibold text-slate-300">
                                {license.usedBy?.username || '—'}
                              </td>
                              <td className="px-5 py-4 text-xs font-medium text-indigo-300">{license.discord || '—'}</td>
                              <td className="px-5 py-4 text-xs font-medium text-slate-400">{license.note || '—'}</td>
                              {showCreatedBy && (
                                <td className="px-5 py-4">
                                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-indigo-500/10 border border-indigo-500/25 text-xs font-bold text-indigo-300 uppercase tracking-wider">
                                    {getCreatorDisplay(license.createdBy, selectedApp?.userId)}
                                  </span>
                                </td>
                              )}
                              <td className="px-5 py-4 text-xs font-semibold text-slate-300 whitespace-nowrap">
                                {formatToDDMMYYYY(license.createdAt, 'N/A', true)}
                              </td>
                              <td className="px-5 py-4 text-right">
                                <LicenseMenu
                                  license={license}
                                  onCopy={copyKey}
                                  onEdit={openEditModal}
                                  onPause={pauseLicense}
                                  onResetHwid={resetLicenseHwid}
                                  onForceClose={forceCloseLicenseUser}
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
          {effectiveSelectedCount > 0 && (
            <div className="fixed bottom-3 sm:bottom-5 left-1/2 -translate-x-1/2 lg:left-[calc(50%+145px)] w-[calc(100%-1.5rem)] sm:w-[calc(100%-2rem)] max-w-4xl z-[999]">
              <div className="bg-[#101018]/95 backdrop-blur-xl border border-primary-500/30 px-3.5 py-3 sm:px-5 sm:py-3.5 rounded-2xl shadow-2xl flex flex-col sm:flex-row sm:flex-wrap sm:items-center sm:justify-between gap-2.5 sm:gap-3 max-h-[45vh] overflow-y-auto animate-bulk-in">
                <div className="flex items-center justify-between sm:justify-start gap-3">
                  <div className="text-xs sm:text-sm font-semibold text-gray-300">
                    Selected: <span className="text-primary-400 font-mono">{effectiveSelectedCount}</span> key(s)
                  </div>
                  <button
                    onClick={() => { setSelectedLicenseIds([]); setSelectAllMatching(false) }}
                    className="sm:hidden text-[11px] font-bold text-gray-300 hover:text-white px-2.5 py-1 rounded-lg bg-white/5 border border-white/10"
                  >
                    Clear
                  </button>
                </div>
                <div className="grid grid-cols-3 sm:flex sm:flex-wrap items-center gap-1.5 sm:gap-2 w-full sm:w-auto">
                  <button
                    onClick={handleBulkCopyKeys}
                    className="px-2 sm:px-3 py-2 bg-indigo-500/10 hover:bg-indigo-500/20 border border-indigo-500/20 text-indigo-400 text-[11px] sm:text-xs font-bold rounded-xl transition-all flex items-center justify-center gap-1 whitespace-nowrap"
                  >
                    📋 Copy
                  </button>
                  <button
                    onClick={() => handleBulkAction('pause')}
                    className="px-2 sm:px-3 py-2 bg-purple-500/10 hover:bg-purple-500/20 border border-purple-500/20 text-purple-400 text-[11px] sm:text-xs font-bold rounded-xl transition-all flex items-center justify-center gap-1 whitespace-nowrap"
                  >
                    ⏸️ Pause
                  </button>
                  <button
                    onClick={() => handleBulkAction('unpause')}
                    className="px-2 sm:px-3 py-2 bg-emerald-500/10 hover:bg-emerald-500/20 border border-emerald-500/20 text-emerald-400 text-[11px] sm:text-xs font-bold rounded-xl transition-all flex items-center justify-center gap-1 whitespace-nowrap"
                  >
                    ▶️ Unpause
                  </button>
                  <button
                    onClick={() => handleBulkAction('reset-hwid')}
                    className="px-2 sm:px-3 py-2 bg-sky-500/10 hover:bg-sky-500/20 border border-sky-500/20 text-sky-300 text-[11px] sm:text-xs font-bold rounded-xl transition-all flex items-center justify-center gap-1 whitespace-nowrap"
                  >
                    🔄 Reset HWID
                  </button>
                  <button
                    onClick={() => setShowExtendModal(true)}
                    className="px-2 sm:px-3 py-2 bg-indigo-500/15 hover:bg-indigo-500/25 border border-indigo-500/30 text-indigo-200 text-[11px] sm:text-xs font-bold rounded-xl transition-all flex items-center justify-center gap-1 whitespace-nowrap"
                  >
                    ⏱️ Add Time
                  </button>
                  <button
                    onClick={() => handleBulkAction('force-close')}
                    className="px-2 sm:px-3 py-2 bg-rose-500/10 hover:bg-rose-500/20 border border-rose-500/25 text-rose-300 text-[11px] sm:text-xs font-bold rounded-xl transition-all flex items-center justify-center gap-1 whitespace-nowrap"
                  >
                    💥 Crash
                  </button>
                  <button
                    onClick={() => handleBulkAction('revoke')}
                    className="px-2 sm:px-3 py-2 bg-yellow-500/10 hover:bg-yellow-500/20 border border-yellow-500/20 text-yellow-400 text-[11px] sm:text-xs font-bold rounded-xl transition-all flex items-center justify-center gap-1 whitespace-nowrap"
                  >
                    🚫 Revoke
                  </button>
                  <button
                    onClick={() => handleBulkAction('unrevoke')}
                    className="px-2 sm:px-3 py-2 bg-green-500/10 hover:bg-green-500/20 border border-green-500/20 text-green-400 text-[11px] sm:text-xs font-bold rounded-xl transition-all flex items-center justify-center gap-1 whitespace-nowrap"
                  >
                    ✅ Unrevoke
                  </button>
                  <button
                    onClick={() => handleBulkAction('delete')}
                    className="px-2 sm:px-3 py-2 bg-red-500/10 hover:bg-red-500/20 border border-red-500/20 text-red-400 text-[11px] sm:text-xs font-bold rounded-xl transition-all flex items-center justify-center gap-1 whitespace-nowrap"
                  >
                    🗑️ Delete
                  </button>
                </div>
                <button
                  onClick={() => { setSelectedLicenseIds([]); setSelectAllMatching(false) }}
                  className="hidden sm:inline-block text-xs font-bold text-gray-500 hover:text-gray-300 transition-colors"
                >
                  Cancel
                </button>
              </div>
            </div>
          )}
        </>
      )}

      {/* ── Bulk Extend Time Modal ────────────────────────────────────────── */}
      {showExtendModal && (
        <div className="fixed inset-0 bg-black/80 backdrop-blur-md flex items-center justify-center p-4 z-50 animate-modal-backdrop">
          <div className="modal-card max-w-md w-full">
            <div className="flex justify-between items-center mb-4">
              <div className="flex items-center gap-2.5">
                <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-indigo-500/15 border border-indigo-500/30 text-indigo-400">
                  <ClockIcon className="w-5 h-5" />
                </span>
                <div>
                  <h2 className="text-lg font-bold text-white">Add Time to Selected Licenses</h2>
                  <p className="text-xs text-slate-400">Applying to {effectiveSelectedCount} license(s)</p>
                </div>
              </div>
              <button onClick={() => setShowExtendModal(false)} className="text-gray-400 hover:text-white"><XMarkIcon className="w-5 h-5" /></button>
            </div>
            <div className="space-y-4">
              <label className="flex items-center justify-between px-4 py-3 bg-dark-bg border border-dark-border rounded-xl cursor-pointer">
                <span className="text-sm font-medium text-slate-200">Upgrade selected keys &amp; users to Lifetime</span>
                <input type="checkbox" checked={extendMakeLifetime} onChange={(e) => setExtendMakeLifetime(e.target.checked)} className="w-4 h-4 accent-indigo-600" />
              </label>
              {!extendMakeLifetime && (
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs font-bold uppercase text-slate-400 mb-2">Days to Add</label>
                    <input type="number" min="0" value={extendDays} onChange={(e) => setExtendDays(e.target.value)} className="input" />
                  </div>
                  <div>
                    <label className="block text-xs font-bold uppercase text-slate-400 mb-2">Hours to Add</label>
                    <input type="number" min="0" value={extendHours} onChange={(e) => setExtendHours(e.target.value)} className="input" />
                  </div>
                </div>
              )}
              <div className="flex gap-2 pt-2">
                <button onClick={() => setShowExtendModal(false)} className="btn btn-secondary flex-1">Cancel</button>
                <button onClick={submitExtendTime} className="btn btn-primary flex-1">Apply Time</button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ── Generated Batch Keys Result Modal ─────────────────────────────── */}
      {generatedKeysModal.length > 0 && (
        <div className="fixed inset-0 bg-black/80 backdrop-blur-md flex items-center justify-center p-4 z-50 animate-modal-backdrop">
          <div className="modal-card max-w-md w-full">
            <div className="flex justify-between items-center mb-3">
              <div className="flex items-center gap-2.5">
                <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-emerald-500/15 border border-emerald-500/30 text-emerald-400">
                  <CheckIcon className="w-5 h-5" />
                </span>
                <div>
                  <h2 className="text-lg font-bold text-white">{generatedKeysModal.length} License Key{generatedKeysModal.length === 1 ? '' : 's'} Generated</h2>
                  <p className="text-xs text-slate-400">Ready to copy and send to buyer</p>
                </div>
              </div>
              <button onClick={() => setGeneratedKeysModal([])} className="text-gray-400 hover:text-white"><XMarkIcon className="w-5 h-5" /></button>
            </div>

            <div className="max-h-60 overflow-y-auto space-y-2 rounded-xl border border-white/10 bg-black/40 p-3 mb-4">
              {generatedKeysModal.map((k, idx) => (
                <div key={k} className="flex items-center justify-between gap-2 rounded-lg bg-white/[0.03] border border-white/[0.06] px-3 py-2">
                  <div className="flex items-center gap-2 min-w-0">
                    <span className="text-[10px] font-bold text-slate-500 w-4">{idx + 1}.</span>
                    <code className="font-mono text-xs text-emerald-300 truncate">{k}</code>
                  </div>
                  <button
                    type="button"
                    onClick={() => copyKey(k)}
                    className="shrink-0 p-1.5 rounded-lg bg-white/5 hover:bg-indigo-500/20 text-slate-300 hover:text-indigo-300 transition-colors"
                    title="Copy key"
                  >
                    <DocumentDuplicateIcon className="w-3.5 h-3.5" />
                  </button>
                </div>
              ))}
            </div>

            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => setGeneratedKeysModal([])}
                className="btn btn-secondary flex-1"
              >
                Close
              </button>
              <button
                type="button"
                onClick={() => {
                  navigator.clipboard.writeText(generatedKeysModal.join('\n'))
                  toast.success(`Copied all ${generatedKeysModal.length} key(s)!`)
                }}
                className="btn btn-primary flex-1"
              >
                Copy All ({generatedKeysModal.length})
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ── Generate Modal ────────────────────────────────────────────── */}
      {showGenerateModal && (
        <div className="fixed inset-0 bg-black/80 backdrop-blur-md flex items-center justify-center p-4 z-50 animate-modal-backdrop">
          <div className="modal-card max-w-md w-full">
            <div className="flex justify-between items-center mb-4">
              <h2 className="text-xl font-bold">Generate Licenses</h2>
              <button onClick={() => setShowGenerateModal(false)} className="text-gray-400 hover:text-white"><XMarkIcon className="w-5 h-5" /></button>
            </div>
            <div className="space-y-4">
              <div>
                <div className="flex items-center justify-between mb-2">
                  <label className="block text-sm font-medium">Amount <span className="text-red-400">*</span></label>
                  <span className="text-[11px] text-slate-400 font-semibold">Max 10 keys</span>
                </div>
                <input
                  type="number"
                  value={form.count}
                  onChange={(e) => setForm({ ...form, count: e.target.value })}
                  className="input"
                  min="1"
                  max="10"
                  placeholder="1 to 10"
                />
              </div>
              <div>
                <label className="block text-sm font-medium mb-2">License Mask <span className="text-xs text-gray-500 font-normal">(Optional)</span></label>
                <input
                  type="text"
                  value={form.mask}
                  onChange={(e) => setForm({ ...form, mask: e.target.value })}
                  className="input"
                  placeholder="e.g. Adarsh or ADARSH-####-####"
                />
                <p className="text-xs text-gray-500 mt-1">
                  Leave empty for short 4-part key. Enter a name like <code className="text-slate-300">Adarsh</code> or use <code className="text-slate-300">#</code> for random characters.
                </p>
              </div>
              <div>
                <label className="block text-sm font-medium mb-2">Subscription Level</label>
                <select value={form.subscriptionLevel} onChange={(e) => setForm({ ...form, subscriptionLevel: parseInt(e.target.value, 10) })} className="input">
                  {[1,2,3,4,5].map(n => <option key={n} value={n}>{n} {n === 1 ? '(default)' : ''}</option>)}
                </select>
              </div>
              <div>
                <label className="block text-sm font-medium mb-2">Note <span className="text-xs text-gray-500 font-normal">(Optional)</span></label>
                <input type="text" value={form.note} onChange={(e) => setForm({ ...form, note: e.target.value })} className="input" placeholder="Optional note" />
              </div>
              <div>
                <label className="block text-sm font-medium mb-2">Discord Username / Account <span className="text-xs text-gray-500 font-normal">(Optional)</span></label>
                <input type="text" value={form.discord} onChange={(e) => setForm({ ...form, discord: e.target.value })} className="input" placeholder="Buyer Discord username if any" />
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
                    <input type="number" value={form.expiryDuration} onChange={(e) => setForm({ ...form, expiryDuration: e.target.value })} className="input" min="1" />
                  </div>
                )}
              </div>
              <div className="flex gap-2 pt-2">
                <button onClick={() => setShowGenerateModal(false)} className="btn btn-secondary flex-1">Cancel</button>
                <button onClick={generateLicenses} disabled={generating} className="btn btn-primary flex-1">
                  {generating ? 'Generating...' : 'Generate'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ── Edit Modal ────────────────────────────────────────────────── */}
      {showEditModal && editTarget && (
        <div className="fixed inset-0 bg-black/80 backdrop-blur-md flex items-center justify-center p-4 z-50 animate-modal-backdrop">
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
                <label className="block text-sm font-medium mb-2">Discord Username / Account</label>
                <input type="text" value={editData.discord} onChange={(e) => setEditData({ ...editData, discord: e.target.value })} className="input" placeholder="Buyer Discord username (optional)" />
              </div>
              <div>
                <label className="block text-sm font-medium mb-2">Subscription Level</label>
                <select value={editData.subscriptionLevel} onChange={(e) => setEditData({ ...editData, subscriptionLevel: parseInt(e.target.value, 10) })} className="input">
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
                    <input type="number" value={editData.expiryDuration} onChange={(e) => setEditData({ ...editData, expiryDuration: e.target.value })} className="input" min="1" />
                  </div>
                )}
              </div>
              <div className="flex gap-2 pt-2">
                <button onClick={() => setShowEditModal(false)} disabled={savingEdit} className="btn btn-secondary flex-1">Cancel</button>
                <button onClick={saveEdit} disabled={savingEdit} className="btn btn-primary flex-1">{savingEdit ? 'Saving...' : 'Save'}</button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ── Blacklist Modal ───────────────────────────────────────────── */}
      {showBlacklistModal && blacklistTarget && (
        <div className="fixed inset-0 bg-black/70 flex items-center justify-center p-4 z-50 animate-modal-backdrop">
          <div className="w-full max-w-md bg-[#13131a] border border-dark-border rounded-2xl p-5 sm:p-6 max-h-[90vh] overflow-y-auto shadow-2xl animate-modal-in">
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
                <button onClick={() => setShowBlacklistModal(false)} disabled={blacklisting} className="flex-1 py-3 px-4 bg-dark-bg hover:bg-dark-hover border border-dark-border rounded-xl text-sm font-semibold text-gray-300 transition-all disabled:opacity-50">
                  Cancel
                </button>
                <button onClick={executeBlacklist} disabled={blacklisting} className="flex-1 py-3 px-4 bg-red-600 hover:bg-red-500 rounded-xl text-sm font-semibold text-white transition-all flex items-center justify-center gap-2 disabled:opacity-50">
                  <div className="w-4 h-4 rounded-full bg-white/20 flex items-center justify-center">
                    <span className="text-xs font-bold">—</span>
                  </div>
                  {blacklisting ? 'Banning...' : 'Ban License'}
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
                  disabled={confirming}
                  className="flex-1 px-4 py-3 bg-white/5 hover:bg-white/10 text-gray-300 rounded-2xl text-sm font-bold transition-all disabled:opacity-50"
                >
                  Cancel
                </button>
                <button
                  disabled={confirming}
                  onClick={async () => {
                    if (confirming) return
                    setConfirming(true)
                    try {
                      await confirmModal.onConfirm()
                    } finally {
                      setConfirming(false)
                    }
                  }}
                  className={`flex-1 px-4 py-3 rounded-2xl text-sm font-bold text-white transition-all shadow-lg disabled:opacity-50 ${
                    confirmModal.type === 'danger' ? 'bg-red-600 hover:bg-red-500 shadow-red-900/20' :
                    confirmModal.type === 'warning' ? 'bg-yellow-600 hover:bg-yellow-500 shadow-yellow-900/20' :
                    'bg-indigo-600 hover:bg-indigo-500 shadow-indigo-900/20'
                  }`}
                >
                  {confirming ? 'Working...' : confirmModal.confirmText}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
