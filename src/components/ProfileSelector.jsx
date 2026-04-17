import React, { useEffect, useRef, useState } from 'react';
import { Check, Plus, Trash2, UserRound, X } from 'lucide-react';

export default function ProfileSelector({
  profiles,
  activeProfile,
  onSwitch,
  onCreate,
  onDelete,
  disabled = false,
  compact = false,
}) {
  const [isCreating, setIsCreating] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [newProfileName, setNewProfileName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const inputRef = useRef(null);

  const isDisabled = disabled || busy;

  useEffect(() => {
    if (!isCreating) return;
    inputRef.current?.focus();
    inputRef.current?.select();
  }, [isCreating]);

  useEffect(() => {
    setConfirmDelete(false);
  }, [activeProfile]);

  const openCreate = () => {
    if (isDisabled) return;
    setError('');
    setNewProfileName('');
    setIsCreating(true);
  };

  const cancelCreate = () => {
    if (busy) return;
    setIsCreating(false);
    setNewProfileName('');
    setError('');
  };

  const runAsyncAction = async (action, fallbackMessage) => {
    setBusy(true);
    setError('');
    try {
      await action();
    } catch (err) {
      setError(err instanceof Error ? err.message : fallbackMessage);
    } finally {
      setBusy(false);
    }
  };

  const handleCreate = async () => {
    const name = newProfileName.trim();
    if (!name) {
      setError('Enter a profile name.');
      return;
    }

    await runAsyncAction(async () => {
      await onCreate?.(name);
      setNewProfileName('');
      setIsCreating(false);
    }, 'Unable to create profile.');
  };

  const handleDelete = async () => {
    if (!activeProfile || isDisabled) return;
    if (!confirmDelete) {
      setConfirmDelete(true);
      setError(`Click delete again to remove "${activeProfile}".`);
      return;
    }
    await runAsyncAction(async () => {
      await onDelete?.(activeProfile);
      setConfirmDelete(false);
    }, 'Unable to delete profile.');
  };

  const handleSwitch = async (event) => {
    const nextProfile = event.target.value;
    if (!nextProfile || nextProfile === activeProfile || isDisabled) return;
    await runAsyncAction(async () => {
      await onSwitch?.(nextProfile);
      setConfirmDelete(false);
    }, 'Unable to switch profile.');
  };

  return (
    <div className="flex flex-col gap-2">
      <div className={`flex items-center gap-2 ${compact ? '' : 'bg-white/5 border border-white/10 rounded-xl px-3 py-2'}`}>
        <div className="flex items-center gap-1.5 text-gray-300 shrink-0">
          <UserRound size={14} />
          {!compact && <span className="text-xs">Profile</span>}
        </div>
        <select
          value={activeProfile || ''}
          onChange={handleSwitch}
          disabled={isDisabled}
          className="bg-[#1a1a1d] border border-white/10 rounded-lg px-2 py-1.5 text-xs text-white min-w-[120px] outline-none"
        >
          {!profiles?.length && (
            <option value="">No profile selected</option>
          )}
          {(profiles || []).map((profile) => (
            <option key={profile.name} value={profile.name}>
              {profile.name}
            </option>
          ))}
        </select>
        <button
          type="button"
          onClick={isCreating ? handleCreate : openCreate}
          disabled={isDisabled}
          className="p-1.5 rounded-lg text-gray-300 hover:text-white hover:bg-white/10 transition disabled:opacity-50"
          title={isCreating ? 'Create profile' : 'Add profile'}
        >
          {isCreating ? <Check size={14} /> : <Plus size={14} />}
        </button>
        {isCreating && (
          <button
            type="button"
            onClick={cancelCreate}
            disabled={busy}
            className="p-1.5 rounded-lg text-gray-400 hover:text-white hover:bg-white/10 transition disabled:opacity-40"
            title="Cancel"
          >
            <X size={14} />
          </button>
        )}
        <button
          type="button"
          onClick={handleDelete}
          disabled={isDisabled || !activeProfile}
          className={`p-1.5 rounded-lg transition disabled:opacity-30 ${
            confirmDelete
              ? 'text-red-300 bg-red-500/10 hover:bg-red-500/20'
              : 'text-gray-400 hover:text-red-300 hover:bg-white/10'
          }`}
          title={confirmDelete ? `Confirm delete ${activeProfile}` : 'Delete active profile'}
        >
          <Trash2 size={14} />
        </button>
      </div>

      {isCreating && (
        <div className={`flex items-center gap-2 ${compact ? '' : 'px-1'}`}>
          <input
            ref={inputRef}
            type="text"
            value={newProfileName}
            onChange={(event) => setNewProfileName(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault();
                handleCreate();
              }
              if (event.key === 'Escape') {
                event.preventDefault();
                cancelCreate();
              }
            }}
            disabled={busy}
            placeholder="New profile name"
            className="flex-1 bg-[#1a1a1d] border border-white/10 rounded-lg px-3 py-2 text-xs text-white outline-none"
          />
        </div>
      )}

      {error && (
        <div className={`${compact ? '' : 'px-1'} text-[11px] text-red-400`}>
          {error}
        </div>
      )}
    </div>
  );
}
