import { Switch } from "@/components/shared/Switch";

interface DriveHeaderProps {
  name: string;
  /** Whether agents may change the files. Null until loaded, which leaves the row empty. */
  writable: boolean | null;
  saving: boolean;
  onChangeAccess(writable: boolean): void;
}

/** Top of the drive's file column: its name, then what connected agents may do with it. */
export default function DriveHeader({ name, writable, saving, onChangeAccess }: DriveHeaderProps) {
  return (
    <>
      <div className="panel-bar px-3.5">
        <span className="font-semibold text-[15px] tracking-[-0.01em] truncate" title={name}>
          {name}
        </span>
      </div>
      <div className="flex items-center flex-shrink-0 px-3.5 min-h-10 border-b border-border">
        {writable !== null && (
          <Switch
            checked={writable}
            onChange={onChangeAccess}
            label="Agents can edit"
            title="Off: connected agents can read this drive but not change it."
            disabled={saving}
            className="flex-1 justify-between"
          />
        )}
      </div>
    </>
  );
}
