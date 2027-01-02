import { useEffect, useRef, useState, type ChangeEvent, type DragEvent } from "react";
import { ovptCx, type OvptRequiredTestIdProps } from "./types.ts";

export interface OvptFileUploadProps extends OvptRequiredTestIdProps {
  readonly label: string;
  readonly buttonLabel: string;
  readonly hint?: string;
  readonly accept?: string;
  readonly multiple?: boolean;
  readonly disabled?: boolean;
  readonly maxSizeBytes?: number;
  readonly selectedFiles?: ReadonlyArray<string>;
  readonly onFilesSelected: (files: File[]) => void;
  readonly onValidationError?: (code: "file-too-large", file: File) => void;
  readonly className?: string;
}

export function OvptFileUpload({
  testId,
  label,
  buttonLabel,
  hint,
  accept,
  multiple = false,
  disabled = false,
  maxSizeBytes,
  selectedFiles,
  onFilesSelected,
  onValidationError,
  className,
}: OvptFileUploadProps) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const dragDepthRef = useRef(0);
  const [dragging, setDragging] = useState(false);

  useEffect(() => {
    if (disabled) {
      dragDepthRef.current = 0;
      setDragging(false);
    }
  }, [disabled]);

  function dispatchFiles(fileList: FileList | null) {
    if (!fileList || fileList.length === 0) {
      return;
    }
    const accepted: File[] = [];
    for (let i = 0; i < fileList.length; i += 1) {
      const file = fileList.item(i);
      if (!file) {
        continue;
      }
      if (maxSizeBytes !== undefined && file.size > maxSizeBytes) {
        onValidationError?.("file-too-large", file);
        continue;
      }
      accepted.push(file);
      if (!multiple) {
        break;
      }
    }
    if (accepted.length > 0) {
      onFilesSelected(accepted);
    }
  }

  function handleInputChange(event: ChangeEvent<HTMLInputElement>) {
    dispatchFiles(event.target.files);
    event.target.value = "";
  }

  function handleDragEnter(event: DragEvent<HTMLElement>) {
    if (disabled) {
      return;
    }
    event.preventDefault();
    dragDepthRef.current += 1;
    setDragging(true);
  }

  function handleDragOver(event: DragEvent<HTMLElement>) {
    if (disabled) {
      return;
    }
    event.preventDefault();
    setDragging(true);
  }

  function handleDragLeave(event?: DragEvent<HTMLElement>) {
    const nextTarget = (event?.relatedTarget ?? null) as Node | null;
    if (nextTarget && event?.currentTarget?.contains(nextTarget)) {
      return;
    }
    if (dragDepthRef.current > 0) {
      dragDepthRef.current -= 1;
      if (dragDepthRef.current > 0 && !nextTarget) {
        return;
      }
    }
    dragDepthRef.current = 0;
    setDragging(false);
  }

  function handleDrop(event: DragEvent<HTMLElement>) {
    event.preventDefault();
    dragDepthRef.current = 0;
    setDragging(false);
    if (disabled) {
      return;
    }
    dispatchFiles(event.dataTransfer.files);
  }

  const isDragging = !disabled && dragging;

  return (
    <section
      aria-label={label}
      data-testid={testId}
      data-dragging={isDragging ? "true" : "false"}
      className={ovptCx("ovpt-ui-upload", disabled && "ovpt-ui-upload--disabled", className)}
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      <input
        ref={inputRef}
        type="file"
        className="ovpt-sr-only"
        tabIndex={-1}
        aria-label={label}
        data-testid={`${testId}-input`}
        accept={accept}
        multiple={multiple}
        disabled={disabled}
        onChange={handleInputChange}
      />
      <p className="ovpt-ui-upload-label" data-testid={`${testId}-label`}>
        {label}
      </p>
      {hint ? (
        <p className="ovpt-ui-upload-hint" data-testid={`${testId}-hint`}>
          {hint}
        </p>
      ) : null}
      <button
        type="button"
        data-testid={`${testId}-trigger`}
        className="ovpt-ui-upload-btn"
        disabled={disabled}
        onClick={() => inputRef.current?.click()}
      >
        {buttonLabel}
      </button>
      {selectedFiles && selectedFiles.length > 0 ? (
        <ul className="ovpt-ui-upload-files" data-testid={`${testId}-files`}>
          {(() => {
            const seenCounts = new Map<string, number>();
            return selectedFiles.map((fileName) => {
              const occurrence = (seenCounts.get(fileName) ?? 0) + 1;
              seenCounts.set(fileName, occurrence);
              return (
                <li key={`${fileName}::${occurrence}`} className="ovpt-ui-upload-file-chip">
                  {fileName}
                </li>
              );
            });
          })()}
        </ul>
      ) : null}
    </section>
  );
}
