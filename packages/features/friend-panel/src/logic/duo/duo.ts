// La historia en pareja o en grupo (ADR 0030 y 0031): hasta ocho jugadores se unen para una partida, y lo que vence uno contra
// un jefe llega a la de los demás. Los combates siguen siendo de dos: cada uno elige con quién lucha.
// Aquí se decide con quién y qué; cuándo y cómo se escribe en el juego lo decide el motor
// (`Story.catchUp`), porque de eso depende la partida.
//
// Cada uno manda a la sala su estado: su partida, su pareja y los jefes que ha vencido. La partida del otro da lo que le
// falte. Como viaja el estado y no los avisos, aguanta que el otro no esté, los estados de guardado y las partidas
// cargadas otra vez. La pareja se guarda en este PC por cada partida, con lo último que se sabe que tiene guardado: lo que
// no guardó, al salir se pierde, y no debe volver desde aquí (ADR 0043).
import { isUnavailable, type Locale, type Storage } from '@ss-link/core';
import { parseWireRun, sameRun, type DuoSettings, type Story, type StoryRun, type WireRun } from '@ss-link/family-pokemon';
import type { DuoPanel, DuoView } from '../../messages';
import { texts } from '../../texts';
import { type DuoMsg, type DuoProgress, DUO_VERSION, GROUP_MAX, parseDuoMsg, parseProgress, parseEdit, parseSettings, MAX_EDIT_TIME, type SettingsEdit } from './wire';

/** Lo que dura una petición sin contestar. */
export const ASK_MS = 60_000;
/**
 * Tras emparejarse, cuánto se tarda en creer que el otro ha deshecho la pareja porque su estado no la nombra: hasta que
 * le llegue la respuesta, su estado aún no la tiene.
 */
const GRACE_MS = 10_000;
/** Tras caducar una petición, cuánto vale aún un sí que se cruzó con la cancelación. */
const LATE_MS = 10_000;

export interface DuoDeps {
  locale: Locale;
  /** La historia de la partida cargada, o null si el juego no la ofrece. */
  story: () => Story | null;
  send: (to: string, msg: DuoMsg) => void;
  /** Cuenta algo que acaba de pasar, como notificación. */
  notify: (text: string) => void;
  /** Dónde recordar la pareja de cada partida; sin él, dura lo que la sesión. */
  storage: Storage | null;
}

interface PeerState extends DuoProgress {
  run: WireRun | null;
  partner: WireRun | null;
  /** Con quiénes comparte la historia; sin él, una app anterior. */
  group?: WireRun[];
  /** Lo que tiene guardado. Sin él (una app anterior, o un motor que no lo sabe), cuenta como guardado todo. */
  saved?: DuoProgress;
  settings?: SettingsEdit;
}

/** Alguien con quien esta partida comparte la historia. */
interface Member extends DuoProgress {
  partner: WireRun;
  /** Su nombre en la sala cuando os emparejasteis. */
  name: string;
  /** Los jefes que se sabe que tiene guardados: es lo que te llega cuando no está. */
  beaten: string[];
  /** Igual, con los entrenadores corrientes (ADR 0033). */
  trainers: number[];
}

/** Lo que se recuerda de una partida: la pareja, que en un grupo es con quien se lucha, y los demás. */
interface DuoRecord extends Member {
  /** Con 1 (una versión anterior), `beaten` y `trainers` podían no estar guardados en su partida: no se usan. */
  v: 2;
  /** El resto del grupo. Aparte, para que una versión anterior siga leyendo la pareja. */
  others?: Member[];
  /** Lo que tenía vencido esta partida la última vez que se miró: si ahora falta algo, es que ha vuelto atrás. */
  mine: DuoProgress;
  /**
   * Lo que esta partida ha deshecho al volver atrás: solo vuelve si alguien lo tiene guardado. Es del grupo entero y no de cada
   * uno: si no, volvería por un tercero al que otro se lo diera más tarde.
   */
  undone: DuoProgress;
  /** Unirse a sus combates sin preguntar (ADR 0038). Una pareja guardada por una versión anterior no lo tiene. */
  always?: boolean;
  settings?: SettingsEdit;
  /** «Unirme a los salvajes de mi pareja» apagada (ADR 0050): viene encendida, y solo se guarda si se apaga. */
  noWild?: boolean;
}

const hex = (s: string) => Array.from(new TextEncoder().encode(s), (b) => b.toString(16).padStart(2, '0')).join('');
/** El nombre del archivo de una partida en `STORAGE`, dentro de `folder`: historia, ID y nombre en hex. */
export const runFile = (folder: string, run: StoryRun) => `${folder}/${run.story}-${run.trainerId}-${hex(run.name)}.json`;
const storageKey = (run: StoryRun) => runFile('duo', run);

const NOTHING: DuoProgress = { beaten: [], trainers: [] };
const only = ({ beaten, trainers }: DuoProgress): DuoProgress => ({ beaten, trainers });
const same = (a: DuoProgress, b: DuoProgress) => JSON.stringify(only(a)) === JSON.stringify(only(b));
const without = (a: DuoProgress, b: DuoProgress): DuoProgress => ({
  beaten: a.beaten.filter((k) => !b.beaten.includes(k)),
  trainers: a.trainers.filter((t) => !b.trainers.includes(t)),
});
const union = (a: DuoProgress, b: DuoProgress): DuoProgress => ({
  beaten: [...new Set([...a.beaten, ...b.beaten])],
  trainers: [...new Set([...a.trainers, ...b.trainers])].sort((x, y) => x - y),
});

const plain = ({ partner, name, beaten, trainers }: Member): Member => ({ partner, name, beaten, trainers });
/** Con quiénes comparte la historia un jugador. */
const groupOf = (s: PeerState): WireRun[] => s.group ?? (s.partner ? [s.partner] : []);
const names = (runs: readonly WireRun[], run: StoryRun) => runs.some((r) => sameRun(r, run));

function memberFrom(x: unknown): Member | null {
  if (typeof x !== 'object' || x === null) return null;
  const { partner, name } = x as { [k: string]: unknown };
  const run = parseWireRun(partner);
  return run && typeof name === 'string' ? { partner: run, name, ...(parseProgress(x) ?? NOTHING) } : null;
}

function parseRecord(bytes: Uint8Array | null): DuoRecord | null {
  if (!bytes) return null;
  try {
    const x: unknown = JSON.parse(new TextDecoder().decode(bytes));
    if (typeof x !== 'object' || x === null) return null;
    const { v, partner, name, mine, undone, always, settings, noWild, others } = x as { [k: string]: unknown };
    const run = parseWireRun(partner);
    if (!run || typeof name !== 'string') return null;
    // Lo de una versión anterior, o dañado, se olvida: la pareja sigue, y al coincidir con ella se vuelve a saber.
    const saved = (v === 2 && parseProgress(x)) || NOTHING;
    const rest = Array.isArray(others) ? others.map(memberFrom).filter((m) => m !== null).slice(0, GROUP_MAX - 1) : [];
    return { v: 2, partner: run, name, ...(rest.length ? { others: rest } : {}), settings: parseEdit(settings) ?? undefined, ...saved, mine: parseProgress(mine) ?? NOTHING, undone: parseProgress(undone) ?? NOTHING, ...(always === true ? { always } : {}), ...(noWild === true ? { noWild } : {}) };
  } catch {
    return null;
  }
}

export class Duo {
  private readonly names = new Map<string, string>();
  private readonly theirs = new Map<string, PeerState>();
  private mine: DuoProgress & { run: StoryRun | null; saved?: DuoProgress } = { run: null, ...NOTHING };
  /** La pareja de la partida cargada. `undefined`: aún no se sabe (no se ha mirado la partida, o se está leyendo). */
  private record: DuoRecord | null | undefined = undefined;
  /** De qué partida es `record`; null hasta que se mira por primera vez. */
  private recordOf: string | null = null;
  /** Con quién más se aceptó compartir al emparejarse: de ellos no se avisa. */
  private accepted: readonly WireRun[] = [];
  /** Cuándo se ha unido cada uno. */
  private readonly joinedAt = new Map<string, number>();
  private asking: { id: string; until: number } | null = null;
  /**
   * A quién se le ha pedido por última vez y hasta cuándo vale su sí: un poco más que la petición, por si acepta justo
   * cuando caduca. Se olvida al cancelar, al recibir un no, al emparejarse y al cambiar de partida. Un sí de cualquier
   * otro no empareja: nadie se empareja sin pedirlo o aceptarlo.
   */
  private askedOf: { id: string; until: number } | null = null;
  private incoming: { id: string; until: number } | null = null;
  /** Los sitios en los que espera algo de la historia que ha llegado de la pareja (`Story.pending`). */
  private places: string[] = [];
  /** De qué partida y sitio se ha notificado ya: el motor puede dejar de decirlo un momento y volver. */
  private readonly toldPlaces = new Set<string>();
  private sent = '';
  private readonly listeners = new Set<() => void>();

  private readonly t;

  constructor(private readonly deps: DuoDeps) {
    this.t = texts[deps.locale].duo;
  }

  /** Avisa cada vez que cambia algo que enseña la interfaz. */
  onChange(cb: () => void): { dispose(): void } {
    this.listeners.add(cb);
    return { dispose: () => this.listeners.delete(cb) };
  }

  private changed(): void {
    for (const cb of this.listeners) cb();
  }

  private name = (id: string) => this.names.get(id) ?? texts[this.deps.locale].someone;

  /** Los demás jugadores de la sala con los que se puede hablar. */
  peers(list: { id: string; name: string }[]): void {
    const ids = new Set(list.map((p) => p.id));
    const fresh = list.filter((p) => !this.names.has(p.id));
    this.names.clear();
    for (const p of list) this.names.set(p.id, p.name);
    for (const id of [...this.theirs.keys()]) if (!ids.has(id)) this.theirs.delete(id);
    if (this.asking && !ids.has(this.asking.id)) this.asking = null;
    if (this.incoming && !ids.has(this.incoming.id)) this.incoming = null;
    const state = this.state();
    if (state && this.mine.run) for (const p of fresh) this.deps.send(p.id, state);
    this.changed();
  }

  receive(from: string, raw: unknown): void {
    const msg = parseDuoMsg(raw);
    if (!msg || !this.names.has(from)) return;
    switch (msg.t) {
      case 'state': {
        const first = !this.theirs.has(from);
        this.theirs.set(from, { run: msg.run, partner: msg.partner, group: msg.group, beaten: msg.beaten, trainers: msg.trainers, saved: msg.saved, settings: msg.settings });
        this.acceptSettings();
        // Lo primero que se le mandó pudo llegarle antes de que supiera qué juego tenemos, y entonces lo descartó (ADR 0031).
        const state = first ? this.state() : null;
        if (state && this.mine.run) this.deps.send(from, state);
        break;
      }
      case 'ask':
        this.asked(from);
        break;
      case 'cancel':
        if (this.incoming?.id === from) this.incoming = null;
        break;
      case 'answer':
        this.answered(from, msg.yes, msg.taken);
        break;
      case 'end':
        this.left(from);
        break;
    }
    this.changed();
  }

  /** Mira la partida, comparte lo que haga falta y manda el estado si ha cambiado. Se llama a menudo. */
  tick(): void {
    const story = this.deps.story();
    const run = story ? story.run() : null;
    const beaten = story ? story.beaten() : null;
    const trainers = story ? story.trainers() : null;
    const saved = story ? story.saved() : null;
    this.mine =
      isUnavailable(run) || run === null
        ? { run: null, ...NOTHING }
        : {
            run,
            beaten: beaten && !isUnavailable(beaten) ? beaten.map((b) => b.key) : [],
            trainers: trainers && !isUnavailable(trainers) ? trainers : [],
            ...(saved && !isUnavailable(saved) ? { saved: { beaten: saved.beaten.map((b) => b.key), trainers: saved.trainers } } : {}),
          };
    this.follow(this.mine.run);

    const now = Date.now();
    if (this.asking && now > this.asking.until) {
      const { id } = this.asking;
      this.deps.send(id, { v: DUO_VERSION, t: 'cancel' });
      this.deps.notify(this.t.declined(this.name(id)));
      this.asking = null;
      this.changed();
    }
    if (this.incoming && now > this.incoming.until) {
      this.incoming = null;
      this.changed();
    }
    if (this.record && story) {
      this.adopt();
      this.share(story, now);
    }
    // Sin pareja también: el motor aprovecha para devolver a su sitio lo que una versión anterior de la app dejó mal.
    else if (this.mine.run && story) story.catchUp([]);
    this.lookPending(story);
    this.flush();
  }

  /** Mira a dónde hay que ir para que siga la historia. También sin pareja: puede quedar algo de una que ya no está. */
  private lookPending(story: Story | null): void {
    const pending = (this.mine.run && story?.pending?.()) || [];
    const places = isUnavailable(pending) ? [] : pending.map((p) => p.place);
    if (places.join('\n') === this.places.join('\n')) return;
    this.places = places;
    for (const place of places) {
      const key = `${this.recordOf}\n${place}`;
      if (this.toldPlaces.has(key)) continue;
      this.toldPlaces.add(key);
      this.deps.notify(this.t.goTo(place));
    }
    this.changed();
  }

  /** Manda el estado a toda la sala, si ha cambiado. Sin partida, solo si antes la había: que sepan que ya no está. */
  private flush(): void {
    const state = this.state();
    const json = JSON.stringify(state);
    if (state && json !== this.sent && (this.mine.run !== null || this.sent !== '')) {
      this.sent = json;
      this.deps.send('*', state);
    }
  }

  /** Pide a un jugador ser su pareja en esta partida. */
  ask(id: string): void {
    if (this.view(id)?.state !== 'none' || this.asking) return;
    this.asking = { id, until: Date.now() + ASK_MS };
    this.askedOf = { id, until: this.asking.until + LATE_MS };
    this.deps.send(id, { v: DUO_VERSION, t: 'ask' });
    this.changed();
  }

  cancel(): void {
    if (!this.asking) return;
    this.deps.send(this.asking.id, { v: DUO_VERSION, t: 'cancel' });
    this.asking = null;
    this.askedOf = null; // un sí que se cruce con la cancelación ya no vale
    this.changed();
  }

  /** Contesta a quien te lo está pidiendo. */
  answer(yes: boolean): void {
    const asked = this.incoming;
    if (!asked) return;
    this.incoming = null;
    const theirs = this.theirs.get(asked.id)?.run;
    const ok = yes && this.record === null && !!theirs;
    if (ok) this.pair(asked.id, theirs);
    this.deps.send(asked.id, { v: DUO_VERSION, t: 'answer', yes: ok, taken: !ok && !!this.record });
    this.changed();
  }

  /** Deshace la pareja de esta partida, o sale del grupo, estén o no los demás en la sala. */
  end(): void {
    if (!this.record) return;
    for (const m of this.members()) {
      const here = this.idOf(m);
      if (here) this.deps.send(here, { v: DUO_VERSION, t: 'end' });
    }
    this.record = null;
    this.save();
    this.changed();
  }

  /** Elige con quién del grupo luchar. Él tiene que elegirte también (`partner`). */
  pick(id: string): void {
    const chosen = this.members().find((m) => this.idOf(m) === id);
    if (!chosen || chosen === this.record) return;
    this.arrange([chosen, ...this.members().filter((m) => m !== chosen)]);
    this.save();
    this.flush();
    this.changed();
  }

  view(id: string): DuoView | null {
    const run = this.mine.run;
    const state = this.theirs.get(id);
    const theirs = state?.run;
    if (!run || this.record === undefined || !theirs || theirs.story !== run.story) return null;
    const member = this.member(theirs);
    if (member) return member === this.record ? { state: 'partner' } : { state: 'partner', pick: true };
    if (this.record) {
      // Quien ya comparte su historia no se puede invitar: los suyos no lo han aceptado.
      if (this.members().length >= GROUP_MAX || groupOf(state).length) return null;
      const old = [id, ...this.members().map((m) => this.idOf(m))].find((x) => x !== null && !this.theirs.get(x)?.group);
      if (old) return { state: 'update', name: this.name(old) };
    }
    if (this.asking?.id === id) return { state: 'asking' };
    return { state: 'none' };
  }

  panel(): DuoPanel {
    const asked = this.incoming ? { id: this.incoming.id, name: this.name(this.incoming.id), ...this.withThem(this.incoming.id) } : null;
    const pending = this.places.length ? { pending: this.places } : {};
    if (!this.record) return { asked, partner: null, ...pending };
    const members = this.members().map((m) => ({ name: this.nameOf(m), here: this.idOf(m) !== null }));
    const group = members.length > 1 ? { group: members } : {};
    const unpicked = members.length > 1 && members[0].here && !this.partner() ? { unpicked: true as const } : {};
    const partner = { ...members[0], ...unpicked, ...(this.always ? { always: true } : {}), ...(this.joinWild ? {} : { joinWild: false }) };
    return { asked, partner, ...group, ...pending };
  }

  /** Los nombres de con quién más se compartiría la historia al aceptar a un jugador. */
  private withThem(id: string): { group?: string[] } {
    const runs = this.theirs.get(id)?.group ?? [];
    const inRoom = (run: WireRun) => [...this.theirs].find(([, s]) => s.run && sameRun(s.run, run))?.[0];
    return runs.length ? { group: runs.map((run) => this.names.get(inRoom(run) ?? '') ?? run.name) } : {};
  }

  /** Lo que se manda a la sala, o null mientras no se sepa si esta partida tiene pareja. */
  private state(): DuoMsg | null {
    if (this.record === undefined) return null;
    const { run, beaten, trainers, saved } = this.mine;
    return { v: DUO_VERSION, t: 'state', run, partner: this.record?.partner ?? null, group: this.members().map((m) => m.partner), ...(this.record?.settings ? { settings: this.record.settings } : {}), beaten, trainers, ...(saved ? { saved } : {}) };
  }

  /** Al cambiar de partida, se lee su pareja de donde se guarda. */
  private follow(run: StoryRun | null): void {
    const key = run ? storageKey(run) : '';
    if (key === this.recordOf) return;
    this.recordOf = key;
    this.accepted = [];
    this.joinedAt.clear();
    // Lo que se pidió o se preguntó con la partida de antes ya no vale con esta.
    if (this.asking) this.deps.send(this.asking.id, { v: DUO_VERSION, t: 'cancel' });
    if (this.incoming) this.deps.send(this.incoming.id, { v: DUO_VERSION, t: 'answer', yes: false, taken: false });
    this.asking = this.incoming = this.askedOf = null;
    this.record = run && this.deps.storage ? undefined : null;
    this.changed(); // se cierra la pregunta que hubiera en la ventana, y los botones son los de esta partida
    if (!run || !this.deps.storage) return;
    this.deps.storage.get(key).then(
      (bytes) => {
        if (this.recordOf !== key) return;
        this.record = parseRecord(bytes);
        this.flush();
        this.changed();
      },
      () => {
        if (this.recordOf !== key) return;
        this.record = null;
        this.flush();
        this.changed();
      },
    );
  }

  private save(): void {
    const run = this.mine.run;
    if (!run || !this.deps.storage) return;
    const data = new TextEncoder().encode(JSON.stringify(this.record ?? null));
    this.deps.storage.put(storageKey(run), data).catch(() => {
      // Sin poder guardarla, la pareja dura lo que la sesión.
    });
  }

  /** Con quiénes comparte la historia esta partida; el primero, con quien lucha. */
  private members(): Member[] {
    return this.record ? [this.record, ...(this.record.others ?? [])] : [];
  }

  private member = (run: WireRun) => this.members().find((m) => sameRun(m.partner, run));

  /** El jugador de la sala que juega ahora esa partida, o null si no está. */
  private idOf(m: Member): string | null {
    for (const [id, s] of this.theirs) if (s.run && sameRun(s.run, m.partner)) return id;
    return null;
  }

  private nameOf(m: Member): string {
    const here = this.idOf(m);
    return here ? this.name(here) : m.name;
  }

  /** Lo que ha mandado alguien del grupo, si está y también te nombra: solo entonces se comparte con él. */
  private mutual(m: Member): PeerState | null {
    const theirs = this.theirs.get(this.idOf(m) ?? '');
    return theirs && this.mine.run && names(groupOf(theirs), this.mine.run) ? theirs : null;
  }

  /** Deja el grupo con esos, en ese orden: el primero es con quien se lucha. */
  private arrange(members: Member[]): void {
    const [first, ...others] = members.map(plain);
    if (!first || !this.record) return void (this.record = null);
    if (!sameRun(first.partner, this.record.partner)) delete this.record.always; // se dijo para los combates del otro
    Object.assign(this.record, first);
    if (others.length) this.record.others = others;
    else delete this.record.others;
  }

  /** Tu pareja, si está en la sala y tú eres la suya: solo entonces se pelea con ella. */
  partner(): { id: string; name: string } | null {
    const id = this.record ? this.idOf(this.record) : null;
    const theirs = id === null ? null : this.theirs.get(id)?.partner;
    return id !== null && theirs && this.mine.run && sameRun(theirs, this.mine.run) ? { id, name: this.name(id) } : null;
  }

  /** La partida cargada, o null si no hay (otro juego, la pantalla de título). */
  get run(): StoryRun | null {
    return this.mine.run;
  }

  /** Si esta partida tiene pareja, esté o no en la sala, o null mientras no se sabe (se está leyendo). */
  get paired(): boolean | null {
    return this.record === undefined ? null : !!this.record;
  }

  get settings(): DuoSettings {
    const { difficulty, bosses, trainers } = this.record?.settings ?? { difficulty: 'Normal', bosses: -2, trainers: -2 };
    return { difficulty, bosses, trainers };
  }

  configure(value: unknown): void {
    const settings = parseSettings(value);
    if (!this.record || !settings) return;
    const at = Math.min(MAX_EDIT_TIME, Math.max(Date.now(), (this.record.settings?.at ?? 0) + 1));
    this.record.settings = { ...settings, at };
    this.save();
    this.flush();
    this.changed();
  }

  private acceptSettings(): void {
    for (const m of this.members()) {
      const next = this.mutual(m)?.settings;
      if (!this.record || !next) continue;
      const old = this.record.settings;
      // Si ambos editan en el mismo milisegundo, los campos validados están siempre en el mismo orden.
      if (old && (old.at > next.at || (old.at === next.at && JSON.stringify(old) >= JSON.stringify(next)))) continue;
      this.record.settings = next;
      this.save();
      this.deps.notify(this.t.settingsChanged(this.nameOf(m)));
      this.changed();
    }
  }

  /** Unirse a sus combates sin preguntar. Se recuerda con la pareja. */
  get always(): boolean {
    return this.record?.always === true;
  }
  set always(on: boolean) {
    if (!this.record || this.always === on) return;
    if (on) this.record.always = true;
    else delete this.record.always;
    this.save();
    this.changed();
  }

  /** «Unirme a los salvajes de mi pareja» (ADR 0050): encendida si no se ha apagado. Se recuerda con la pareja. */
  get joinWild(): boolean {
    return this.record?.noWild !== true;
  }
  set joinWild(on: boolean) {
    if (!this.record || this.joinWild === on) return;
    if (on) delete this.record.noWild;
    else this.record.noWild = true;
    this.save();
    this.changed();
  }

  private pair(id: string, run: WireRun): void {
    this.join(id, run);
    this.accepted = this.theirs.get(id)?.group ?? [];
    // La petición que estuviera esperando a otro se retira: ya no puede ser su pareja.
    if (this.asking && this.asking.id !== id) this.deps.send(this.asking.id, { v: DUO_VERSION, t: 'cancel' });
    this.asking = null;
    this.askedOf = null;
    // Ya no se puede aceptar otra: la pregunta que hubiera abierta se cierra y su autor lo sabe.
    if (this.incoming && this.incoming.id !== id) this.deps.send(this.incoming.id, { v: DUO_VERSION, t: 'answer', yes: false, taken: true });
    this.incoming = null;
    this.save();
  }

  /** Añade a la historia de esta partida a un jugador de la sala. */
  private join(id: string, run: WireRun): void {
    const theirs = this.theirs.get(id);
    const member: Member = { partner: run, name: this.name(id), ...only(theirs?.saved ?? theirs ?? NOTHING) };
    if (this.record) this.record.others = [...(this.record.others ?? []), member];
    else this.record = { v: 2, ...member, mine: only(this.mine), undone: NOTHING };
    this.joinedAt.set(storageKey(run), Date.now());
  }

  /**
   * Une a quien ha entrado por otro del grupo: tiene que estar en la sala, y él y ese otro, nombrarse los dos. Así nadie vuelve
   * a meter a quien ha salido, aunque otro que no estaba aún lo nombre.
   */
  private adopt(): void {
    const run = this.mine.run;
    if (!run) return;
    for (const [id, { run: theirs, group }] of this.theirs) {
      if (!theirs || !group || sameRun(theirs, run) || this.member(theirs) || this.members().length >= GROUP_MAX) continue;
      if (group.length >= GROUP_MAX && !names(group, run)) continue; // no le cabes
      const between = this.members().some((m) => names(group, m.partner) && names(this.mutual(m)?.group ?? [], theirs));
      if (!between) continue;
      this.join(id, theirs);
      this.save();
      if (!names(this.accepted, theirs)) this.deps.notify(this.t.joined(this.name(id)));
      this.changed();
    }
  }

  /** Alguien ha deshecho la pareja o ha salido del grupo. */
  private left(from: string): void {
    const theirs = this.theirs.get(from);
    const member = theirs?.run && this.member(theirs.run);
    if (!member) return;
    if (theirs.group) theirs.group = []; // hasta su siguiente estado, que nadie lo vuelva a unir (`adopt`)
    this.remove(member);
  }

  private remove(member: Member): void {
    this.deps.notify((this.members().length > 1 ? this.t.leftGroup : this.t.ended)(this.nameOf(member)));
    this.arrange(this.members().filter((m) => !sameRun(m.partner, member.partner)));
    this.save();
    this.changed();
  }

  private asked(from: string): void {
    const theirs = this.theirs.get(from)?.run;
    const run = this.mine.run;
    if (theirs && this.member(theirs)) {
      this.deps.send(from, { v: DUO_VERSION, t: 'answer', yes: true, taken: false });
      return;
    }
    if (this.record) {
      this.deps.send(from, { v: DUO_VERSION, t: 'answer', yes: false, taken: true });
      return;
    }
    const busy = this.incoming !== null && this.incoming.id !== from;
    if (!run || this.record === undefined || !theirs || theirs.story !== run.story || busy) {
      this.deps.send(from, { v: DUO_VERSION, t: 'answer', yes: false, taken: false });
      return;
    }
    this.incoming = { id: from, until: Date.now() + ASK_MS };
  }

  private answered(from: string, yes: boolean, taken: boolean): void {
    const wasAsking = this.asking?.id === from;
    const askedThem = this.askedOf?.id === from && Date.now() <= this.askedOf.until;
    if (wasAsking) this.asking = null;
    if (askedThem && !yes) this.askedOf = null;
    const theirs = this.theirs.get(from)?.run;
    if (yes) {
      if (theirs && this.member(theirs)) return; // ya lo sois
      // Solo si se le pidió y no se canceló, aunque conteste tarde. Si no, se le dice que no hay pareja y no se toca nada.
      if (askedThem && this.record !== undefined && theirs && this.members().length < GROUP_MAX) this.pair(from, theirs);
      else this.deps.send(from, { v: DUO_VERSION, t: 'end' });
      return;
    }
    if (wasAsking) this.deps.notify(taken ? this.t.taken(this.name(from)) : this.t.declined(this.name(from)));
  }

  /** Apunta lo que esta partida ha deshecho al volver atrás: se salió sin guardar, o se cargó un estado (ADR 0043). */
  private noteUndone(record: DuoRecord): void {
    if (same(record.mine, this.mine)) return;
    record.undone = without(union(record.undone, without(record.mine, this.mine)), this.mine);
    record.mine = only(this.mine);
    this.save();
  }

  /**
   * Recoge lo que han vencido los demás y se lo pide a la partida. De quien no está, lo que se sabe que tiene guardado. De quien
   * está, todo lo que ha vencido, menos lo que esta partida ha deshecho y nadie ha guardado: puede que también lo deshagan.
   */
  private share(story: Story, now: number): void {
    const record = this.record!;
    this.noteUndone(record);
    const here: { m: Member; theirs: PeerState }[] = [];
    const away: Member[] = [];
    let everyone = true;
    for (const m of this.members()) {
      const theirs = this.mutual(m);
      if (theirs) here.push({ m, theirs });
      else if (this.idOf(m) === null) {
        away.push(m);
        everyone = false;
      } else if (now - (this.joinedAt.get(storageKey(m.partner)) ?? -Infinity) > GRACE_MS) {
        this.remove(m); // su estado no te nombra: lo ha deshecho sin que estuvieras
      } else everyone = false;
    }
    if (!this.record) return;
    this.acceptSettings();

    let dirty = false;
    for (const { m, theirs } of here) {
      const saved = theirs.saved ?? theirs;
      if (same(m, saved)) continue;
      Object.assign(m, only(saved));
      dirty = true;
    }
    const held = here.reduce((all, { theirs }) => union(all, theirs), NOTHING);
    const saved = here.reduce((all, { m }) => union(all, m), NOTHING);
    // Lo que ya no tiene nadie lo habéis deshecho todos: si alguien lo vence otra vez, es nuevo. Quien falta puede tenerlo aún.
    const undone = without(record.undone, everyone ? union(saved, without(record.undone, held)) : saved);
    if (!same(record.undone, undone)) {
      record.undone = undone;
      dirty = true;
    }
    if (dirty) this.save();

    const { beaten, trainers } = away.reduce((all, m) => union(all, m), without(held, undone));
    let gifts = story.catchUp(beaten, trainers);
    for (const { m, theirs } of [...here, ...away.map((m) => ({ m, theirs: m }))]) {
      const own = gifts.filter((g) => theirs.beaten.includes(g.boss.key));
      if (own.length) this.deps.notify(this.t.news(this.nameOf(m), own.map((g) => g.boss.name), own.flatMap((g) => g.got)));
      gifts = gifts.filter((g) => !own.includes(g));
    }
  }
}
