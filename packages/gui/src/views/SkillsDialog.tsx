import { useEffect, useRef, useState, type ReactElement } from "react";

import { api, type SkillDiff, type SkillItem } from "../api/client";
import { failureText, showToast, toastFailure } from "../ui/toast";
import { DangerDialog } from "../ui/DangerDialog";
import { Icon } from "../ui/icons";
import { useModalLayer } from "../ui/modalLayer";

/** 与出厂版本的行级差异：常驻在编辑器下方，点文件名切到对应文件。 */
function SkillDiffPanel({ diff, onPick }: { diff: SkillDiff | undefined; onPick: (file: string) => void }): ReactElement | null {
  if (!diff) return null;
  const summary = !diff.bundled
    ? "出厂包里没有这一份，属于自建技能"
    : diff.files.length
      ? `${diff.files.length} 个文件与出厂不同`
      : "与出厂版本一致";
  return (
    <section className="skill-diff" aria-label="与出厂版本的差异">
      <div className="skill-diff-head"><b>与出厂版本的差异</b><span className="fs-11 faint">{summary}</span></div>
      {diff.files.map((file) => (
        <div key={file.file} className="skill-diff-file">
          <button type="button" className="skill-diff-name" onClick={() => onPick(file.file)} title="切到这个文件">
            {file.file}
            <span className={`skill-diff-badge ${file.status}`}>{STATUS_TEXT[file.status]}</span>
          </button>
          {file.hunks.map((hunk, at) => (
            <pre key={at} className="skill-diff-hunk">
              {hunk.map((line, index) => (
                <span key={index} className={`skill-diff-line ${line.kind}`}>{`${line.kind === "add" ? "+" : line.kind === "del" ? "-" : " "}${line.text}\n`}</span>
              ))}
            </pre>
          ))}
        </div>
      ))}
    </section>
  );
}

const STATUS_TEXT = { added: "用户新增", removed: "用户删除", modified: "已修改" } as const;

/** 用户技能：出厂技能也可编辑，写前由引擎留 .bak；技能内可新建文件，支持上传与润色。 */
export function SkillsDialog({ onClose }: { onClose: () => void }): ReactElement {
  const [skills, setSkills] = useState<SkillItem[]>([]);
  const [active, setActive] = useState("");
  const [activeFile, setActiveFile] = useState("SKILL.md");
  const [text, setText] = useState("");
  const [files, setFiles] = useState<string[]>([]);
  const [diff, setDiff] = useState<SkillDiff | undefined>(undefined);
  const [checked, setChecked] = useState<{ errors: string[]; warnings: string[] } | undefined>(undefined);
  const [dirty, setDirty] = useState(false);
  const [newFile, setNewFile] = useState("");
  const [showNew, setShowNew] = useState(false);
  const [name, setName] = useState("");
  const [ask, setAsk] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const upload = useRef<HTMLInputElement>(null);

  const leave = (): boolean => !dirty || window.confirm("当前文件有未保存改动，仍要离开吗？");
  const close = (): void => { if (leave()) onClose(); };
  useModalLayer(close);

  const load = async (select?: string, file = "SKILL.md"): Promise<void> => {
    const next = await api.getSkills();
    setSkills(next.skills);
    const target = select ?? (active || next.skills[0]?.name) ?? "";
    const picked = next.skills.find((item) => item.name === target)?.files.includes(file) ? file : "SKILL.md";
    setActive(target);
    setActiveFile(picked);
    setDirty(false);
    setChecked(undefined);
    if (target) {
      const [skill, compared] = await Promise.all([api.readSkillFile(target, picked), api.skillDiff(target)]);
      setText(skill.text);
      setFiles(skill.files);
      setDiff(compared);
    } else {
      setText("");
      setFiles([]);
      setDiff(undefined);
    }
  };

  useEffect(() => {
    void load().catch((reason: unknown) => setError(failureText("读取技能失败", reason)));
  }, []);

  const run = async (task: () => Promise<void>): Promise<void> => {
    setBusy(true);
    setError("");
    try { await task(); } catch (reason) { setError(failureText("操作失败", reason)); toastFailure("操作失败", reason); }
    finally { setBusy(false); }
  };

  const select = (skill: SkillItem): void => { if (!leave()) return; void run(async () => { await load(skill.name); }); };
  const pickFile = (file: string): void => {
    if (file === activeFile || !leave()) return;
    void run(async () => { setActiveFile(file); setText((await api.readSkillFile(active, file)).text); setDirty(false); setChecked(undefined); });
  };
  const save = (): void => { void run(async () => {
    if (activeFile === "SKILL.md") await api.writeSkill(active, text);
    else await api.writeSkillFile(active, activeFile, text);
    showToast("已保存");
    setDirty(false);
    await load(active, activeFile);
  }); };
  const makeFile = (): void => { void run(async () => {
    const file = newFile.trim();
    await api.createSkillFile(active, file);
    setNewFile("");
    setShowNew(false);
    showToast(`已新建 ${file}`);
    await load(active, file);
  }); };
  const verify = (): void => { void run(async () => {
    const result = await api.verifySkill(active);
    setChecked(result);
    showToast(result.errors.length ? `发现 ${result.errors.length} 个问题` : "校验通过");
  }); };
  const create = (): void => { void run(async () => {
    const created = await api.createSkill(name.trim());
    setName("");
    showToast("已新建技能");
    await load(name.trim());
  }); };
  const drop = (): void => { void run(async () => { await api.deleteSkill(active); showToast("已删除技能"); await load(); }); };
  const restore = (): void => { void run(async () => {
    if (!leave()) return;
    await api.restoreSkills();
    showToast("已恢复出厂技能");
    await load();
  }); };

  const polish = (instruction?: string): void => { void run(async () => {
    const result = await api.polishText(text, `技能 ${active} 的 ${activeFile}`, instruction);
    setText(result.text);
    setDirty(true);
    setAsk("");
    showToast(instruction ? "已按指令改写，确认后保存" : "已润色，确认后保存");
  }); };

  const onUpload = (file: File): void => { void run(async () => {
    const base64 = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).split(",")[1] ?? "");
      reader.onerror = () => reject(new Error("读文件失败"));
      reader.readAsDataURL(file);
    });
    const skillName = file.name.replace(/\.(md|zip)$/i, "").toLowerCase().replace(/[^a-z0-9_-]/g, "-") || "uploaded-skill";
    await api.uploadSkill(skillName, file.name, base64);
    showToast("已上传技能");
    await load(skillName);
  }); };

  return (
    <div className="modal-mask" onMouseDown={(event) => { if (event.target === event.currentTarget) close(); }}>
      <div className="modal xwide" role="dialog" aria-modal="true" aria-label="技能">
        <div className="modal-head"><h3>技能</h3><button type="button" className="icon-btn" aria-label="关闭" onClick={close}><span aria-hidden>×</span></button></div>
        <div className="modal-body">
          <div className="skills-layout">
            <aside className="skills-list">
              <div className="skills-new">
                <input className="text-input" value={name} placeholder="新技能名" aria-label="新技能名" spellCheck={false} onChange={(event) => setName(event.target.value)} />
                <button type="button" className="btn btn-ghost btn-sm" disabled={busy || !name.trim()} onClick={create}>新建</button>
              </div>
              <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={() => upload.current?.click()}>上传 .md / .zip</button>
              <input ref={upload} type="file" accept=".md,.zip" hidden onChange={(event) => { const file = event.target.files?.[0]; if (file) onUpload(file); event.target.value = ""; }} />
              <div className="skills-items">
                {skills.map((skill) => (
                  <button key={skill.name} type="button" className={`skills-item${skill.name === active ? " active" : ""}`} onClick={() => select(skill)}>
                    <b>{skill.name}</b>
                    <span className="fs-11 faint">{skill.description || "（无描述）"}</span>
                    <span className="fs-11 faint">{!skill.bundled ? "自定义" : skill.modified ? "已修改" : "出厂"}</span>
                  </button>
                ))}
                {!skills.length ? <p className="field-note">还没有技能</p> : null}
              </div>
              <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={restore}>恢复出厂</button>
            </aside>
            <section className="skills-editor">
              <div className="skill-file-tabs" role="tablist" aria-label="技能文件">
                {files.map((file) => (
                  <button key={file} type="button" role="tab" aria-selected={file === activeFile}
                    className={`skill-file-tab${file === activeFile ? " active" : ""}${file === activeFile && dirty ? " dirty" : ""}`}
                    onClick={() => pickFile(file)}>{file}</button>
                ))}
                <button type="button" className="skill-file-add" title="在技能里新建文件" aria-label="新建文件" disabled={!active} onClick={() => setShowNew(true)}>＋</button>
              </div>
              {showNew ? (
                <div className="skill-new-file">
                  <input className="text-input" value={newFile} placeholder="文件名，如 notes.md" aria-label="新文件名" spellCheck={false}
                    onChange={(event) => setNewFile(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter" && newFile.trim()) makeFile(); }} />
                  <button type="button" className="btn btn-ghost btn-sm" disabled={busy || !newFile.trim()} onClick={makeFile}>创建</button>
                  <button type="button" className="btn btn-ghost btn-sm" onClick={() => { setShowNew(false); setNewFile(""); }}>取消</button>
                </div>
              ) : null}
              <textarea className="text-input profile-editor" value={text} spellCheck={false} aria-label={`${activeFile} 正文`} onChange={(event) => { setText(event.target.value); setDirty(true); }} />
              <SkillDiffPanel diff={diff} onPick={pickFile} />
              {checked ? (
                <div className={`skill-check-result${checked.errors.length ? " bad" : ""}`}>
                  <b>校验结果</b>
                  <span>{checked.errors.length ? checked.errors.join("；") : "通过"}</span>
                  {checked.warnings.length ? <span className="faint">{checked.warnings.join("；")}</span> : null}
                </div>
              ) : null}
              <div className="profile-ask">
                <input className="text-input" value={ask} placeholder="让 agent 改，例如：把步骤精简成 3 步" aria-label="对技能说一句话" onChange={(event) => setAsk(event.target.value)} />
                {/* 一个发送口：空输入 = 润色全文，有输入 = 按指令改 */}
                <button type="button" className="send-btn" aria-label="发送" title="发送" disabled={busy || !text.trim()} onClick={() => polish(ask.trim() || undefined)}>
                  <Icon name="send" />
                </button>
                <button type="button" className="btn btn-ghost btn-sm" disabled={busy || !active} onClick={verify}>校验</button>
              </div>
              {error ? <div className="banner banner-danger"><span className="banner-text">{error}</span></div> : null}
            </section>
          </div>
        </div>
        <div className="modal-foot">
          <button type="button" className="btn btn-danger-ghost btn-sm" disabled={!active} onClick={() => setConfirmDelete(true)}>删除</button>
          <span className="modal-note">{active ? `编辑中：${active} / ${activeFile}` : ""}</span>
          <button type="button" className="btn" onClick={close}>取消</button>
          <button type="button" className="btn btn-primary" disabled={busy || !active} onClick={save}>保存</button>
        </div>
      </div>
      {confirmDelete ? (
        <DangerDialog title={`删除技能「${active}」？`} body="目录会被删除；写过的 .bak 版本与恢复出厂不受影响。" deleteLabel="删除" onDelete={() => { setConfirmDelete(false); drop(); }} onClose={() => setConfirmDelete(false)} />
      ) : null}
    </div>
  );
}
