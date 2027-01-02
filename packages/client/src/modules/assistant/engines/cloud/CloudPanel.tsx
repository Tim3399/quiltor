import { KeyRound, Trash2 } from "lucide-react";
import { type ComponentType, useRef, useState, useSyncExternalStore } from "react";
import { Button, Checkbox, Disclosure, Select, TextField } from "../../../../design";
import { useI18n } from "../../../../i18n";
import type { ProviderProfileId } from "../../../../platform";
import type { CloudStore } from "./cloudStore";
import { type KeyProblem, keyProblem, validModel } from "./keyCheck";
import { CLOUD_PROFILES } from "./profiles";
import "./CloudPanel.css";

/**
 * Where an author enters, sees the end of and forgets her own key (T-264). It opens by itself
 * while there is no key and folds to one line once there is one. What her texts do with a key is
 * said before the field, not in a dialog.
 */
export function createCloudPanel(store: CloudStore): ComponentType {
  return function CloudPanel() {
    const { t } = useI18n();
    const { provider, key, ownModel } = useSyncExternalStore(store.subscribe, store.getState);
    const { name: company, defaultModel } = CLOUD_PROFILES[provider];
    const [open, setOpen] = useState(!key);
    const [typed, setTyped] = useState("");
    const [remember, setRemember] = useState(false);
    const [problem, setProblem] = useState<KeyProblem | null>(null);
    const [badModel, setBadModel] = useState<string | null>(null);
    const panelRef = useRef<HTMLDivElement>(null);
    const keyRef = useRef<HTMLInputElement>(null);

    const problemText = (found: KeyProblem) => {
      if (found.kind === "other") {
        return t("cloudKeyOther", { company: CLOUD_PROFILES[found.provider].name });
      }
      return t(found.kind === "subscription" ? "cloudKeySubscription" : "cloudKeyInvalid");
    };
    const chooseProvider = (id: ProviderProfileId) => {
      setTyped("");
      setProblem(null);
      setBadModel(null);
      store.chooseProvider(id);
    };
    const saveKey = () => {
      const entered = typed.trim();
      const found = keyProblem(entered, provider);
      setProblem(found);
      if (found) {
        keyRef.current?.focus();
        return;
      }
      store.saveKey(entered, remember);
      setTyped("");
      setOpen(false);
      // The button goes with the fields; the line that now names the key takes the focus.
      panelRef.current?.querySelector("summary")?.focus();
    };
    const forgetKey = () => {
      store.forgetKey();
      setRemember(false);
      // The field comes back with the next frame.
      window.setTimeout(() => keyRef.current?.focus());
    };
    const saveModel = (value: string) => {
      const model = value.trim();
      const fits = !model || validModel(model);
      setBadModel(fits ? null : model);
      if (fits) store.chooseModel(model);
    };

    return (
      <div ref={panelRef} className="cloud-panel">
        <Disclosure
          open={open}
          onToggle={(event) => setOpen(event.currentTarget.open)}
          summary={key ? t("cloudStored", { company, end: key.end }) : t("cloudSetUp")}
        >
          <div className="cloud-panel-fields">
            <Select
              label={t("cloudProvider")}
              value={provider}
              onChange={(event) => chooseProvider(event.target.value as ProviderProfileId)}
            >
              {store.offered.map((id) => (
                <option key={id} value={id}>
                  {CLOUD_PROFILES[id].name}
                </option>
              ))}
            </Select>
            <p>{t("cloudNotice", { company })}</p>
            {provider === "openrouter" && <p>{t("cloudNoticeForwards")}</p>}
            {key ? (
              <>
                <p>{t(key.remembered ? "cloudKeptHere" : "cloudKeptForTab")}</p>
                <Button
                  className="cloud-panel-action"
                  size="compact"
                  appearance="secondary"
                  icon={<Trash2 />}
                  onClick={forgetKey}
                >
                  {t("cloudForgetKey")}
                </Button>
              </>
            ) : (
              <>
                {/* No form around it: on a sent form the browser offers to keep the password. */}
                <TextField
                  ref={keyRef}
                  label={t("cloudKey")}
                  hint={t("cloudKeyHint", { company })}
                  error={problem ? problemText(problem) : undefined}
                  type="password"
                  autoComplete="off"
                  spellCheck={false}
                  value={typed}
                  onChange={(event) => setTyped(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key !== "Enter") return;
                    // The focus moves to the line above, which the same key would open again.
                    event.preventDefault();
                    saveKey();
                  }}
                />
                <Checkbox
                  label={t("cloudRemember")}
                  hint={t("cloudRememberHint")}
                  checked={remember}
                  onChange={(event) => setRemember(event.target.checked)}
                />
                <Button
                  className="cloud-panel-action"
                  size="compact"
                  icon={<KeyRound />}
                  onClick={saveKey}
                >
                  {t("cloudUseKey")}
                </Button>
              </>
            )}
            <TextField
              // Another provider has a model of its own.
              key={provider}
              label={t("cloudModel")}
              hint={t("cloudModelHint", { model: defaultModel })}
              error={badModel ? t("cloudModelInvalid", { model: defaultModel }) : undefined}
              autoComplete="off"
              autoCapitalize="off"
              spellCheck={false}
              defaultValue={ownModel}
              placeholder={defaultModel}
              onBlur={(event) => saveModel(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") saveModel(event.currentTarget.value);
              }}
            />
          </div>
        </Disclosure>
      </div>
    );
  };
}
