import { memo, useCallback, useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { ChevronDown, ChevronRight } from 'lucide-react';

import type { LLMProvider, ProviderModelOption, ProviderModelsDefinition } from '@/shared/types';
import { DEFAULT_EFFORT_VALUE } from '@/shared/constants';
import { LLMProviderLogo } from '@/shared/ui';
import { useComposerMenuAnchor } from '@/modules/chat/hooks/useComposerMenuAnchor';
import {
  ComposerMenuHeading,
  ComposerMenuItem,
  ComposerMenuSeparator,
  ComposerMenuSurface,
} from '@/modules/chat/composer/ComposerMenuPrimitives';

type EffortOption = NonNullable<ProviderModelOption['effort']>['values'][number];

const SWITCHABLE_PROVIDERS: Array<{ id: LLMProvider; label: string }> = [
  { id: 'claude', label: 'Claude' },
  { id: 'antigravity', label: 'Antigravity' },
  { id: 'codex', label: 'Codex' },
  { id: 'cursor', label: 'Cursor' },
  { id: 'opencode', label: 'OpenCode' },
];

type ComposerModelMenuProps = {
  provider?: LLMProvider;
  providerModelCatalog?: Partial<Record<LLMProvider, ProviderModelsDefinition>>;
  onSwitchProvider?: (targetProvider: LLMProvider, targetModel: string) => void;
  canSwitchProvider?: boolean;
  effort: string;
  /** Effort values the active provider/model actually accepts; empty hides the section. */
  effortOptions: EffortOption[];
  onSelectEffort: (effort: string) => void;
  model: string;
  /** Model catalog for the active provider; empty hides the section. */
  modelOptions: ProviderModelOption[];
  onSelectModel: (model: string) => void;
  modelsLoading: boolean;
};

/**
 * Rendered by chat's ChatComposer as the popover for choosing the active
 * provider's model, reasoning effort, or switching providers in-place for the
 * next turn.
 */
function ComposerModelMenu({
  provider,
  providerModelCatalog,
  onSwitchProvider,
  canSwitchProvider = true,
  effort,
  effortOptions,
  onSelectEffort,
  model,
  modelOptions,
  onSelectModel,
  modelsLoading,
}: ComposerModelMenuProps) {
  const { t } = useTranslation('chat');
  const [isOpen, setIsOpen] = useState(false);
  const [isModelSectionOpen, setIsModelSectionOpen] = useState(false);
  const [expandedSwitchProvider, setExpandedSwitchProvider] = useState<LLMProvider | null>(null);
  const close = useCallback(() => setIsOpen(false), []);
  const { triggerRef, menuRef, anchor, updateAnchor } = useComposerMenuAnchor(isOpen, close);

  useEffect(() => {
    if (!isOpen) {
      setIsModelSectionOpen(false);
      setExpandedSwitchProvider(null);
    }
  }, [isOpen]);

  const defaultEffortLabel = t('composer.effortDefault', { defaultValue: 'Default' });
  const resolvedEffortOptions = useMemo<EffortOption[]>(
    () => (effortOptions.length > 0 ? [{ value: DEFAULT_EFFORT_VALUE }, ...effortOptions] : []),
    [effortOptions],
  );
  const effortLabel = effort === DEFAULT_EFFORT_VALUE ? defaultEffortLabel : effort;

  const selectedModelOption = useMemo(
    () => modelOptions.find((option) => option.value === model) ?? null,
    [model, modelOptions],
  );
  const modelLabel = selectedModelOption?.label || model;

  const otherProviders = useMemo(() => {
    if (!onSwitchProvider || !providerModelCatalog) {
      return [];
    }
    return SWITCHABLE_PROVIDERS
      .filter((entry) => entry.id !== provider)
      .map((entry) => ({
        ...entry,
        models: providerModelCatalog[entry.id]?.OPTIONS ?? [],
        defaultModel: providerModelCatalog[entry.id]?.DEFAULT ?? '',
      }))
      .filter((entry) => entry.models.length > 0);
  }, [onSwitchProvider, provider, providerModelCatalog]);

  const hasEffortSection = resolvedEffortOptions.length > 0;
  const hasModelSection = modelOptions.length > 0 || modelsLoading;
  const hasSwitchSection = otherProviders.length > 0;
  if (!hasEffortSection && !hasModelSection && !hasSwitchSection) {
    return null;
  }

  const triggerLabel = hasModelSection ? modelLabel : effortLabel;
  const ariaLabel = t('composer.modelMenu', {
    defaultValue: 'Select provider, model and reasoning effort',
  });

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        onClick={() => {
          updateAnchor();
          setIsOpen((current) => !current);
        }}
        className="flex h-8 max-w-28 shrink-0 items-center gap-1.5 rounded-lg border border-border/60 bg-muted/40 px-2 text-xs font-medium text-foreground transition-colors hover:bg-muted sm:max-w-64"
        aria-haspopup="menu"
        aria-expanded={isOpen}
        aria-label={ariaLabel}
        title={ariaLabel}
      >
        {provider && <LLMProviderLogo provider={provider} className="h-3.5 w-3.5 shrink-0" />}
        <span className="truncate">{triggerLabel}</span>
        {hasModelSection && hasEffortSection && effort !== DEFAULT_EFFORT_VALUE && (
          <span className="hidden shrink-0 capitalize text-muted-foreground sm:inline">· {effortLabel}</span>
        )}
      </button>

      {isOpen && anchor && createPortal(
        <ComposerMenuSurface anchor={anchor} menuRef={menuRef} ariaLabel={ariaLabel}>
          {hasEffortSection && (
            <>
              <ComposerMenuHeading>
                {t('composer.reasoning', { defaultValue: 'Reasoning' })}
              </ComposerMenuHeading>
              {resolvedEffortOptions.map((option) => (
                <ComposerMenuItem
                  key={option.value}
                  label={option.value === DEFAULT_EFFORT_VALUE ? defaultEffortLabel : option.value}
                  description={option.description}
                  isSelected={option.value === effort}
                  onSelect={() => {
                    onSelectEffort(option.value);
                    setIsOpen(false);
                  }}
                  className="capitalize"
                />
              ))}
            </>
          )}

          {hasModelSection && (
            <>
              {hasEffortSection && <ComposerMenuSeparator />}
              <ComposerMenuItem
                role="menuitem"
                label={modelLabel}
                isSelected={false}
                onSelect={() => setIsModelSectionOpen((current) => !current)}
                trailing={
                  isModelSectionOpen
                    ? <ChevronDown className="h-3.5 w-3.5 text-muted-foreground" />
                    : <ChevronRight className="h-3.5 w-3.5 text-muted-foreground" />
                }
                className="text-muted-foreground"
              />

              {isModelSectionOpen && (
                <>
                  <ComposerMenuHeading>
                    {t('composer.model', { defaultValue: 'Model' })}
                  </ComposerMenuHeading>
                  {modelOptions.length === 0 && modelsLoading && (
                    <p className="px-2.5 py-1.5 text-sm text-muted-foreground">
                      {t('composer.loadingModels', { defaultValue: 'Loading models…' })}
                    </p>
                  )}
                  {modelOptions.map((option) => (
                    <ComposerMenuItem
                      key={option.value}
                      label={option.label || option.value}
                      isSelected={option.value === model}
                      onSelect={() => {
                        onSelectModel(option.value);
                        setIsOpen(false);
                      }}
                    />
                  ))}
                </>
              )}
            </>
          )}

          {hasSwitchSection && (
            <>
              {(hasEffortSection || hasModelSection) && <ComposerMenuSeparator />}
              <ComposerMenuHeading>
                {t('composer.switchProvider', { defaultValue: 'Switch provider' })}
              </ComposerMenuHeading>
              {!canSwitchProvider && (
                <p className="px-2.5 py-1 text-xs text-muted-foreground">
                  {t('composer.switchProviderBusy', { defaultValue: 'Wait for current turn to finish' })}
                </p>
              )}
              {canSwitchProvider && otherProviders.map((entry) => {
                const expanded = expandedSwitchProvider === entry.id;
                return (
                  <div key={entry.id}>
                    <ComposerMenuItem
                      role="menuitem"
                      label={entry.label}
                      isSelected={false}
                      onSelect={() => setExpandedSwitchProvider(expanded ? null : entry.id)}
                      trailing={
                        expanded
                          ? <ChevronDown className="h-3.5 w-3.5 text-muted-foreground" />
                          : <ChevronRight className="h-3.5 w-3.5 text-muted-foreground" />
                      }
                    />
                    {expanded && entry.models.map((opt) => (
                      <ComposerMenuItem
                        key={`${entry.id}:${opt.value}`}
                        label={opt.label || opt.value}
                        isSelected={false}
                        className="pl-5 text-xs"
                        onSelect={() => {
                          onSwitchProvider?.(entry.id, opt.value);
                          setIsOpen(false);
                        }}
                      />
                    ))}
                  </div>
                );
              })}
            </>
          )}
        </ComposerMenuSurface>,
        document.body,
      )}
    </>
  );
}

/** Memoized: the composer re-renders on every keystroke and none of this menu's props change while typing. */
export default memo(ComposerModelMenu);
