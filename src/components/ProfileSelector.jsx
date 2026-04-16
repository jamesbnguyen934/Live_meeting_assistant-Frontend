import React from 'react';
import { Plus, Trash2, UserRound } from 'lucide-react';

export default function ProfileSelector({
  profiles,
  activeProfile,
  onSwitch,
  onCreate,
  onDelete,
  disabled = false,
  compact = false,
}) {
  const handleCreate = () => {
    const name = window.prompt('Enter a profile name');
    if (!name) return;
    onCreate?.(name);
  };

  const handleDelete = () => {
    if (!activeProfile || activeProfile === 'default') return;
    if (!window.confirm(`Delete profile "${activeProfile}"? This removes its local data.`)) return;
    onDelete?.(activeProfile);
  };

  return (
    <div className={`flex items-center gap-2 ${compact ? '' : 'bg-white/5 border border-white/10 rounded-xl px-3 py-2'}`}>
      <div className="flex items-center gap-1.5 text-gray-300 shrink-0">
        <UserRound size={14} />
        {!compact && <span className="text-xs">Profile</span>}
      </div>
      <select
        value={activeProfile || ''}
        onChange={(e) => onSwitch?.(e.target.value)}
        disabled={disabled}
        className="bg-[#1a1a1d] border border-white/10 rounded-lg px-2 py-1.5 text-xs text-white min-w-[120px] outline-none"
      >
        {(profiles || []).map((profile) => (
          <option key={profile.name} value={profile.name}>
            {profile.name}
          </option>
        ))}
      </select>
      <button
        onClick={handleCreate}
        disabled={disabled}
        className="p-1.5 rounded-lg text-gray-300 hover:text-white hover:bg-white/10 transition disabled:opacity-50"
        title="Create profile"
      >
        <Plus size={14} />
      </button>
      <button
        onClick={handleDelete}
        disabled={disabled || !activeProfile || activeProfile === 'default'}
        className="p-1.5 rounded-lg text-gray-400 hover:text-red-300 hover:bg-white/10 transition disabled:opacity-30"
        title="Delete active profile"
      >
        <Trash2 size={14} />
      </button>
    </div>
  );
}
