import type { MatchProjection, ServerSnapshot } from '../protocol/protocol';
import type { SlotId } from '../core/slots';
import type { ClientVariantDescriptor, PresentationRegistry, SeasonClientManifest, VariantPresentation } from '../core/variant';
import type { BoilClock } from '../animation/boilClock';
import { AnimationTimeline } from '../animation/animationTimeline';
import { assetLoader, type AssetLease } from '../assets/assetLoader';
import { validateClientSeason } from '../core/clientSeason';
import { runLoadingScreen } from '../loading/loadingScreen';
import { mountTitleScreen } from '../title/titleScreen';
import { showSignUpDialog } from '../title/signUpDialog';
import { showEmailLoginDialog } from '../title/emailLoginDialog';
import { showGuestNameDialog } from '../title/guestNameDialog';
import { showClaimAccountDialog } from '../title/claimAccountDialog';
import { showGuestLogoutDialog } from '../title/guestLogoutDialog';
import { playStarburstWipe } from '../renderer/starburstWipe';
import { CurtainWipe } from '../renderer/curtainWipe';
import { mountVariantSelectScreen } from '../variantSelect/variantSelectScreen';
import { mountScoreboardScreen } from '../scoreboard/scoreboardScreen';
import type { LocalMatchGrant, LocalMatchKind, ShellSessionAdapter } from './shellSessionAdapter';
import { mountDisconnectResult, mountErrorScreen, mountLobbyScreen, mountMatchFoundScreen, showConnectionModal, type LobbyScreenMount } from './shellScreens';
import { MatchFlowDirector, statesForMatch } from './matchFlowDirector';
import type { VariantSelectScreen } from '../variantSelect/variantSelectScreen';
import { mountUniversalMenu, selectUniversalMenuMode, type UniversalMenu, type UniversalMenuOptions } from './universalMenu';
import { createEmptyWhiteboard, type WhiteboardServerMessage, type WhiteboardSnapshot } from '../whiteboard/protocol';
import type { LobbyPlayer } from '../lobby/protocol';
import { beats } from '../core/time';
import { MusicDirector } from '../audio/musicDirector';
import { destroySoundCatalog, MATCH_FOUND_SOUND_MS, playCatalogSound } from '../audio/soundCatalog';
import { LocalAbmMatch, type TutorialEnding } from './localAbmMatch';
import { randomId } from '../core/randomId';
import { mountAbmLetterModal } from './abmNewsletterModal';
import { mountAccountScreen } from './accountScreen';
import { mountProgressScreen } from './progressScreen';
import type { ProgressAward } from '../core/progression';
import { createClassRewardFlow, mountClassRewardScreen } from './classRewardScreen';
import { AlertSystem, STANDARD_CONFIRMATION_GEOMETRY } from '../ui/alertSystem';
import { ABM_TUTORIAL_SLIDES, mountTutorialSlideshow, tutorialEndingSlide, type TutorialSlideshow } from './tutorialSlideshow';
import type { AbmProjection } from '../variants/attackBlockMana/attackBlockManaTypes';
import { generateRandomName } from '../title/randomName';
import { showPasswordAlert } from '../auth/passwordAlert';
import { showEmblemMenuAlert } from './emblemMenuAlert';
import { showEmblemUnlockAlert } from './emblemUnlockAlert';
import type { EmblemMissionStatus } from '../core/emblemMission';
import { mountPrestigeRewardScreen } from './prestigeRewardScreen';
import { isStreamerModeEnabled } from '../input/streamerMode';
import { showTitleSettingsAlert } from '../title/settingsAlert';

export type ConnectionState = 'connected' | 'reconnecting' | 'offline';
export type ShellDestination = 'title' | 'lobby' | 'account' | 'match-found' | 'slot-picker' | 'scoreboard' | 'gameplay' | 'progress' | 'reward' | 'prestige';

const MARKER_SOUNDS = ['marker-1', 'marker-2', 'marker-3', 'marker-4', 'marker-5', 'marker-6', 'marker-7', 'marker-8', 'marker-9'] as const;

export interface AppControllerOptions {
  readonly clock: BoilClock;
  readonly season: SeasonClientManifest;
  readonly session: ShellSessionAdapter;
}

export class AppController {
  private readonly screenLayer: HTMLElement;
  private readonly modalLayer: HTMLElement;
  private readonly transitionLayer: HTMLElement;
  private readonly alertSystem?: AlertSystem;
  private readonly variants: ReadonlyMap<SlotId, ClientVariantDescriptor>;
  private readonly legacyPresentations?: PresentationRegistry;
  private mounted?: VariantPresentation<unknown, unknown>;
  private assetLease?: AssetLease;
  private lifecycle?: AbortController;
  private screenCleanup?: () => void;
  private modalCleanup?: () => void;
  private letterCleanup?: () => void;
  private unsubscribeSession?: () => void;
  private timeline?: AnimationTimeline;
  private loadRevision = 0;
  private connectionState: ConnectionState = 'offline';
  private destination: ShellDestination = 'title';
  private playerName = '';
  private emblemPlayerId = '';
  private knownMissionIds: Set<string> | null = null;
  private emblemAlerts: EmblemMissionStatus[] = [];
  private emblemAlertOpen = false;
  private openingEmblemPickerFromAlert = false;
  private emblemSyncing = false;
  private emblemResyncRequested = false;
  private emblemAlertReady = false;
  private latestSnapshot?: ServerSnapshot;
  private activeSlot?: SlotId;
  private screenReady: Promise<void> = Promise.resolve();
  private curtain?: CurtainWipe;
  private universalMenu?: UniversalMenu;
  private matchmakingActive = false;
  private lobbyScreen?: LobbyScreenMount;
  private variantSelectScreen?: VariantSelectScreen;
  private matchFlowDirector?: MatchFlowDirector;
  private whiteboard: WhiteboardSnapshot = createEmptyWhiteboard();
  private lobbyPlayers: LobbyPlayer[] = [];
  private lobbySelfId = '';
  private lobbyRosterInitialized = false;
  private lastMarkerSound?: typeof MARKER_SOUNDS[number];
  private terminalCleanup?: () => void;
  private localMatch?: LocalAbmMatch;
  private localMatchAwardMode: 'none' | 'computer' | 'tutorial' = 'none';
  private localMatchGrant?: LocalMatchGrant;
  private localMatchStartRevision = 0;
  private localRewardNotice?: HTMLElement;
  private pendingProgressAward?: ProgressAward;
  private progressAwardMatchId?: string;
  private rewardTransitionStarted = false;
  private returnToLobbyStarted = false;
  private tutorialPending = false;
  private tutorialSlideshow?: TutorialSlideshow;
  private googleSignIn?: AbortController;
  private readonly music = new MusicDirector();
  private readonly onGlobalKeyDown = (event: KeyboardEvent) => {
    if (event.key !== 'Escape' || event.repeat || this.destination === 'title') return;
    event.preventDefault();
    if (this.alertSystem?.hasOpenAlert) { this.alertSystem.closeTop(); return; }
    this.universalMenu ? this.closeUniversalMenu() : this.openUniversalMenu();
  };

  constructor(private readonly container: HTMLElement, private readonly optionsOrRegistry: AppControllerOptions | PresentationRegistry) {
    if (!isControllerOptions(optionsOrRegistry)) {
      this.screenLayer = container;
      this.modalLayer = container;
      this.transitionLayer = container;
      this.legacyPresentations = optionsOrRegistry;
      this.variants = new Map();
    } else {
      const layers = createLayers(container);
      this.screenLayer = layers.screen;
      this.modalLayer = layers.modal;
      this.transitionLayer = layers.transition;
      this.alertSystem = new AlertSystem(this.modalLayer, this.screenLayer, optionsOrRegistry.clock);
      this.variants = validateClientSeason(optionsOrRegistry.season);
      this.matchFlowDirector = new MatchFlowDirector({
        slots: [...this.variants.keys()],
        present: (projection) => this.syncMatchScreen(projection),
        presentTiebreaker: (projection) => this.presentTiebreaker(projection),
        getPicker: () => this.variantSelectScreen,
        onError: (error) => this.showError(error),
      });
    }
  }

  async start(): Promise<void> {
    const options = this.options;
    this.unsubscribeSession = options.session.subscribe({
      connection: (state) => this.setConnectionState(state),
      sessionExpired: () => {
        this.playerName = '';
        void this.navigate('title');
      },
      matchFound: () => {},
      snapshot: (snapshot) => this.receiveSnapshot(snapshot),
      whiteboard: (message) => this.receiveWhiteboard(message),
      roster: (players, selfId) => this.receiveRoster(players, selfId),
      matchmakingRejected: () => {
        this.matchmakingActive = false;
        this.lobbyScreen?.setMatchmaking(false);
      },
    });
    globalThis.addEventListener?.('keydown', this.onGlobalKeyDown as EventListener);
    const removeLoadingScreen = await runLoadingScreen(this.screenLayer, options.clock, assetLoader.retainBundle('shared'), true);
    const googleReturn = options.session.isGoogleSignInReturn();
    const claimEmblemBaseline = googleReturn ? sessionStorage.getItem('super-rps-claim-emblem-baseline') : null;
    sessionStorage.removeItem('super-rps-claim-emblem-baseline');
    const googlePlayer = googleReturn ? await options.session.completeGoogleSignIn() : null;
    if (!googlePlayer) await options.session.prepareTitle();
    const restoredAccount = options.session.accountState();
    this.emblemPlayerId = restoredAccount.playerId;
    if (restoredAccount.playerId) {
      try {
        const feed = await options.session.getEmblemMissions();
        this.knownMissionIds = completedEmblemMissionIds(feed.missions);
      } catch { this.knownMissionIds = null; }
    }
    if (claimEmblemBaseline && googlePlayer) {
      try {
        const baseline = JSON.parse(claimEmblemBaseline) as { playerId: string; missionIds: string[] };
        if (baseline.playerId === restoredAccount.playerId && Array.isArray(baseline.missionIds)) this.knownMissionIds = new Set(baseline.missionIds);
      } catch { /* Ignore stale claim state. */ }
    }
    if (googlePlayer && options.session.hasPendingGoogleName()) this.queueGoogleSignupEmblemAlert();
    this.playerName = googlePlayer?.displayName ?? restoredAccount.displayName;
    this.transitionLayer.replaceChildren(...this.screenLayer.childNodes);
    await this.navigate(googlePlayer || options.session.hasPendingGoogleName() ? 'lobby' : 'title', false);
    await this.screenReady;
    await nextFrame();
    removeLoadingScreen();
    this.showPendingGoogleName();
  }

  async navigate(destination: ShellDestination, animated = true): Promise<void> {
    this.emblemAlertReady = false;
    this.alertSystem?.closeAll();
    this.modalCleanup?.();
    this.modalCleanup = undefined;
    if (this.destination === 'lobby' && destination !== 'lobby') {
      this.setMatchmaking(false);
      this.options.session.leaveLobby();
      this.whiteboard = createEmptyWhiteboard();
      this.lobbyRosterInitialized = false;
    }
    const revision = ++this.loadRevision;
    this.lifecycle?.abort();
    this.googleSignIn?.abort();
    this.googleSignIn = undefined;
    this.lifecycle = new AbortController();
    const signal = this.lifecycle.signal;
    const commit = () => {
      if (revision !== this.loadRevision || signal.aborted) return;
      this.clearScreen();
      this.destination = destination;
      try { this.mountDestination(destination); }
      catch (error) { this.showError(error); }
    };
    if (!animated) { commit(); this.emblemAlertReady = true; void this.syncEmblemAlerts(); return; }
    try {
      const curtain = this.getCurtain();
      curtain.setDecorationForeground(destination === 'reward');
      curtain.setOpenDecoration(destination === 'lobby' || destination === 'account' || destination === 'slot-picker' || destination === 'scoreboard');
      await curtain.transition(commit, signal);
      if (!signal.aborted && revision === this.loadRevision) { this.emblemAlertReady = true; void this.syncEmblemAlerts(); }
    }
    catch (error) { if (!signal.aborted) this.showError(error); }
  }

  private async syncEmblemAlerts(): Promise<void> {
    if (this.connectionState !== 'connected' || (this.destination !== 'lobby' && this.destination !== 'account')) return;
    if (this.options.session.hasPendingGoogleName()) return;
    const account = this.options.session.accountState();
    const changedPlayer = account.playerId !== this.emblemPlayerId;
    if (account.playerId !== this.emblemPlayerId) {
      this.emblemPlayerId = account.playerId;
      this.knownMissionIds = null;
      this.emblemAlerts = [];
    }
    if (!account.playerId) return;
    if (this.emblemSyncing) { this.emblemResyncRequested = true; return; }
    this.emblemSyncing = true;
    try {
      const feed = await this.options.session.getEmblemMissions();
      if (account.playerId !== this.options.session.accountState().playerId) return;
      if (!changedPlayer && this.knownMissionIds) this.emblemAlerts.push(...newEmblemMissionAlerts(this.knownMissionIds, feed.missions));
      this.knownMissionIds = completedEmblemMissionIds(feed.missions);
      this.showNextEmblemAlert();
    } catch (error) {
      console.error('Could not load emblem unlocks.', error);
    } finally {
      this.emblemSyncing = false;
      if (this.emblemResyncRequested) { this.emblemResyncRequested = false; void this.syncEmblemAlerts(); }
    }
  }

  private showNextEmblemAlert(): void {
    if (this.emblemAlertOpen || this.openingEmblemPickerFromAlert || !this.emblemAlertReady || !this.alertSystem || (this.destination !== 'lobby' && this.destination !== 'account')) return;
    const mission = this.emblemAlerts.shift();
    if (!mission) return;
    this.emblemAlertOpen = true;
    void showEmblemUnlockAlert(this.alertSystem, this.options.clock, mission, () => this.openEmblemPickerFromAlert()).finally(() => {
      this.emblemAlertOpen = false;
      this.showNextEmblemAlert();
    });
  }

  private openEmblemPickerFromAlert(): void {
    this.openingEmblemPickerFromAlert = true;
    queueMicrotask(() => {
      void (async () => {
        try {
          if (this.destination !== 'lobby') await this.navigate('lobby');
          await this.lobbyScreen?.openEmblemsFromMissions();
        } catch (error) {
          this.showError(error);
        } finally {
          this.openingEmblemPickerFromAlert = false;
          this.showNextEmblemAlert();
        }
      })();
    });
  }

  async loadSlot(slotId: SlotId, send?: (command: unknown) => void): Promise<void> {
    const descriptor = this.variants.get(slotId);
    const loader = descriptor?.loadPresentation ?? this.legacyPresentations?.get(slotId);
    if (!loader) throw new Error(`No presentation registered for ${slotId}.`);
    const revision = ++this.loadRevision;
    const presentation = await loader();
    const lease = await presentation.preload();
    if (revision !== this.loadRevision) { lease.release(); presentation.unmount(); return; }
    this.clearPresentation();
    this.lifecycle = new AbortController();
    this.mounted = presentation;
    this.assetLease = lease;
    this.activeSlot = slotId;
    const emit = send ?? ((command: unknown) => {
      if (this.localMatch) {
        this.localMatch.send(command);
        if (isTutorialMoveCommand(command)) this.tutorialSlideshow?.complete('move');
      }
      else if (this.connectionState === 'connected') this.options.session.send(command);
    });
    const account = isControllerOptions(this.optionsOrRegistry) ? this.optionsOrRegistry.session.accountState() : undefined;
    presentation.mount({
      container: this.screenLayer, signal: this.lifecycle.signal, send: emit,
      openMenu: () => this.openUniversalMenu(), backToLobby: () => this.returnToLobbyFromMatch(),
      matchProgressComplete: () => void this.completeMatchProgressFlow(),
      self: this.matchProjection?.self ?? 'p1', players: this.matchProjection?.players,
      hideOpponentCustomEmblems: isStreamerModeEnabled(),
      showOpponentCounterpick: this.localMatchAwardMode !== 'computer',
      setOpeningCountdownActive: (active) => {
        if (this.localMatchAwardMode !== 'computer') return;
        if (active) this.localMatch?.pauseComputer();
        else this.localMatch?.resumeComputer();
      },
      music: this.music,
      ...(account ? { unlockedClassIds: account.unlockedClassIds, bonusClassId: account.bonusClassId } : {}),
    });
    this.timeline = new AnimationTimeline(({ event, serverTime }) => {
      if (this.latestSnapshot) {
        presentation.render(variantProjection(this.latestSnapshot.projection), [event], serverTime, this.pendingProgressAward);
      }
    });
    if (descriptor?.variantId === 'attack-block-mana') {
      if (this.localMatchAwardMode === 'computer') this.music.enterPracticeAbm();
      else if (this.localMatch) this.music.enterAbm();
      else this.music.enterOnlineAbm();
    }
  }

  receiveSnapshot(snapshot: ServerSnapshot, local = false): void {
    if (isControllerOptions(this.optionsOrRegistry) && (local ? !this.localMatch : this.connectionState !== 'connected' || Boolean(this.localMatch))) return;
    if (this.latestSnapshot?.matchId === snapshot.matchId && snapshot.revision < this.latestSnapshot.revision) return;
    this.latestSnapshot = snapshot;
    this.prepareProgressAward(snapshot, local);
    if (isMatchProjection(snapshot.projection)) {
      // A slow socket can miss the brief match-found phase entirely.
      // Any authoritative match snapshot means this queue attempt is over.
      if (this.matchmakingActive) {
        this.matchmakingActive = false;
        this.lobbyScreen?.setMatchmaking(false);
      }
      this.matchFlowDirector?.receiveSnapshot(snapshot as ServerSnapshot<MatchProjection>);
    }
    if (this.mounted) {
      this.mounted.render(variantProjection(snapshot.projection), snapshot.events, snapshot.serverTime, this.pendingProgressAward);
      this.timeline?.schedule(snapshot.events, snapshot.serverTime);
    }
  }

  render(snapshot: ServerSnapshot): void { this.receiveSnapshot(snapshot); }

  setConnectionState(state: ConnectionState): void {
    const recovered = this.connectionState !== 'connected' && state === 'connected';
    this.connectionState = state;
    if (state !== 'connected') this.lobbyRosterInitialized = false;
    if (state !== 'connected') this.closeUniversalMenu();
    if (state !== 'connected') this.alertSystem?.closeAll();
    this.modalCleanup?.();
    this.modalCleanup = undefined;
    this.terminalCleanup?.();
    this.terminalCleanup = undefined;
    this.lobbyScreen?.setConnectionState(state);
    if (recovered && this.emblemAlertReady) void this.syncEmblemAlerts();
    if (state !== 'connected' && this.destination !== 'title' && this.destination !== 'lobby' && !this.localMatch) {
      this.timeline?.cancel(true);
      this.modalCleanup = showConnectionModal(this.modalLayer, state);
    }
  }

  getConnectionState(): ConnectionState { return this.connectionState; }

  unmount(): void {
    this.loadRevision++;
    globalThis.removeEventListener?.('keydown', this.onGlobalKeyDown as EventListener);
    this.closeUniversalMenu();
    this.alertSystem?.destroy();
    this.lifecycle?.abort();
    this.lifecycle = undefined;
    this.googleSignIn?.abort();
    this.googleSignIn = undefined;
    this.clearScreen();
    this.modalCleanup?.();
    this.modalCleanup = undefined;
    this.terminalCleanup?.();
    this.terminalCleanup = undefined;
    this.unsubscribeSession?.();
    this.unsubscribeSession = undefined;
    this.curtain?.destroy();
    this.curtain = undefined;
    this.setMatchmaking(false);
    this.matchFlowDirector?.cancel();
    this.localMatch?.destroy();
    this.localMatch = undefined;
    this.localMatchGrant = undefined;
    this.localRewardNotice?.remove();
    this.localRewardNotice = undefined;
    this.music.leaveAbm();
    destroySoundCatalog();
    if (isControllerOptions(this.optionsOrRegistry)) this.optionsOrRegistry.session.destroy();
  }

  private mountDestination(destination: ShellDestination): void {
    const options = this.options;
    if (destination === 'title') this.music.enterTitle();
    else if (destination === 'lobby') this.music.enterLobby();
    if (destination === 'title') {
      const titleAccount = options.session.accountState();
      const enterLobby = (name: string) => {
        this.playerName = name;
        this.music.enterLobby();
        void options.session.enterLobby(name).then((profile) => {
          this.playerName = profile.displayName;
          return this.navigate('lobby');
        }).catch((error) => {
          this.music.enterTitle();
          this.showError(error, 'title');
        });
      };
      const title = mountTitleScreen(this.screenLayer, options.clock, () => {
        if (!this.alertSystem) { enterLobby(generateRandomName()); return; }
        void showGuestNameDialog(this.alertSystem, options.clock).then((name) => { if (name) enterLobby(name); });
      },
      () => options.session.getOnlinePlayerCount(), (trigger) => this.openAbmLetter(trigger), {
        session: titleAccount.playerId ? (titleAccount.accountType === 'guest' ? 'guest' : 'protected') : 'none',
        displayName: titleAccount.displayName, emailAuthAvailable: titleAccount.emailAuthAvailable,
        emailSignupAvailable: titleAccount.emailSignupAvailable,
      }, () => enterLobby(titleAccount.displayName), () => {
        if (titleAccount.accountType === 'guest' && titleAccount.playerId) void this.startGoogleSignIn('claim', '', 'lobby');
        else void this.startGoogleSignIn('title', generateRandomName());
      }, async (email, password) => {
        await options.session.signInWithEmail(email, password);
        this.playerName = options.session.accountState().displayName;
        await this.navigate('lobby');
      }, (email) => {
        if (!this.alertSystem) return;
        showPasswordAlert(this.alertSystem, options.clock, email, 'forgot',
          (address) => options.session.requestPasswordCode(address),
          (address, code, password) => options.session.updateEmailPassword(address, code, password));
      },
      async (email) => {
        await options.session.requestEmailLogin(email);
        if (!this.alertSystem) return;
        const complete = await showEmailLoginDialog(this.alertSystem, options.clock, email, {
          verify: (code) => options.session.verifyEmailLogin(email, code),
          resend: () => options.session.requestEmailLogin(email),
        });
        if (complete) {
          this.playerName = options.session.accountState().displayName;
          await this.navigate('lobby');
        }
      }, () => {
        if (!this.alertSystem) return;
        this.music.enterLobby();
        void showSignUpDialog(this.alertSystem, options.clock, {
          request: (displayName, email, legalAccepted) => options.session.requestEmailSignup(displayName, email, legalAccepted),
          verify: (email, code, password) => options.session.verifyEmailSignup(email, code, password),
          resend: (displayName, email) => options.session.resendEmailSignup(displayName, email),
        }).then(async (complete) => {
          if (!complete) { this.music.enterTitle(); return; }
          this.playerName = options.session.accountState().displayName;
          await this.navigate('lobby');
        }).catch((error) => { this.music.enterTitle(); this.showError(error, 'title'); });
      }, () => {
        if (titleAccount.accountType !== 'guest') { void this.logOutToTitle(); return; }
        if (!this.alertSystem) return;
        void showGuestLogoutDialog(this.alertSystem).then((confirmed) => { if (confirmed) void this.logOutToTitle(); });
      }, () => {
        if (!this.alertSystem) return;
        void showClaimAccountDialog(this.alertSystem).then((method) => {
          if (method === 'google') { void this.startGoogleSignIn('claim', '', 'lobby'); return; }
          if (method !== 'email') return;
          this.music.enterLobby();
          void showSignUpDialog(this.alertSystem!, options.clock, {
            request: (displayName, email, legalAccepted) => options.session.requestEmailSignup(displayName, email, legalAccepted),
            verify: (email, code, password) => options.session.verifyEmailSignup(email, code, password),
            resend: (displayName, email) => options.session.resendEmailSignup(displayName, email),
          }, titleAccount.displayName).then(async (complete) => {
            if (!complete) { this.music.enterTitle(); return; }
            this.playerName = options.session.accountState().displayName;
            await this.navigate('lobby');
          }).catch((error) => { this.music.enterTitle(); this.showError(error, 'title'); });
        });
      }, () => {
        if (this.alertSystem) showTitleSettingsAlert(this.alertSystem, options.clock);
      });
      this.screenCleanup = title;
      this.screenReady = title.ready;
    } else if (destination === 'lobby') {
      options.session.resumeLobby();
      this.screenReady = Promise.resolve();
      this.modalCleanup?.();
      this.modalCleanup = undefined;
      const account = options.session.accountState();
      const lobby = mountLobbyScreen(
        this.screenLayer,
        options.clock,
        this.playerName,
        this.matchmakingActive,
        (active) => this.setMatchmaking(active),
        () => this.startPractice(),
        () => this.startTutorial(),
        () => this.openUniversalMenu(),
        (message) => options.session.sendWhiteboard(message),
        account.level,
        account.prestigeCount,
        account.unlockedClassIds.length,
        account.level === 21 ? 10_000 : account.totalProgressUnits % 10_000,
        account.unlockAllClasses,
        account.equippedEmblem,
        account.ownedEmblems,
        account.customEmblem,
        ({ equipped, owned, customEmblem, onChosen }) => showEmblemMenuAlert(
          this.alertSystem!, options.clock, equipped, owned, customEmblem,
          () => options.session.getEmblemMissions(),
          (emblem) => options.session.setEquippedEmblem(emblem),
          (emblem) => onChosen(emblem, options.session.accountState().customEmblem),
          () => lobby.openCustomEmblemEditor(),
        ),
        { whiteboardDisabled: isStreamerModeEnabled(), testMode: account.unlockAllClasses, loadMissions: () => options.session.getEmblemMissions(), customEmblemEditor: {
          load: () => options.session.getCustomEmblem(),
          showError: (message) => this.alertSystem?.show({
            ariaLabel: 'Custom emblem save failed', title: 'Custom emblem save failed', content: message,
            geometry: STANDARD_CONFIRMATION_GEOMETRY, dismissible: true, actions: [],
          }),
          save: async (document, artwork) => {
            await options.session.saveCustomEmblem(document, artwork);
            const meta = options.session.accountState().customEmblem;
            if (!meta) throw new Error('Saved custom emblem is unavailable.');
            return meta;
          },
        } },
        account.bonusClassId,
      );
      lobby.receiveWhiteboard({ type: 'snapshot', board: this.whiteboard });
      lobby.updateRoster(this.lobbyPlayers, this.lobbySelfId);
      lobby.setConnectionState(this.connectionState);
      this.lobbyScreen = lobby;
      this.screenCleanup = lobby;
    } else if (destination === 'account') {
      this.screenReady = Promise.resolve();
      const account = mountAccountScreen(this.screenLayer, options.clock, this.alertSystem!, options.session.accountState(), async (name) => {
        const profile = await options.session.updateDisplayName(name);
        this.playerName = profile.displayName;
        return options.session.accountState();
      }, () => void this.startGoogleSignIn('claim'), () => void this.logOutToTitle(), () => void this.returnFromAccount(),
      () => options.session.requestAccountDeletionCode(), async (code) => {
        await options.session.deleteAccount(code);
        this.playerName = '';
        void this.navigate('title');
      }, () => this.confirmGoogleDeletion(), (email) => options.session.requestPasswordCode(email),
      (email, code, password, remove) => options.session.updateEmailPassword(email, code, password, remove),
      async (displayName) => {
        if (!this.alertSystem) return undefined;
        const complete = await showSignUpDialog(this.alertSystem, options.clock, {
          request: (name, email, legalAccepted) => options.session.requestEmailSignup(name, email, legalAccepted),
          verify: (email, code, password) => options.session.verifyEmailSignup(email, code, password),
          resend: (name, email) => options.session.resendEmailSignup(name, email),
        }, displayName);
        if (!complete) return undefined;
        const next = options.session.accountState();
        this.playerName = next.displayName;
        return next;
      });
      this.screenCleanup = () => account.destroy();
    } else if (destination === 'match-found') {
      const projection = this.matchProjection;
      if (!projection) throw new Error('Match information is unavailable.');
      this.screenCleanup = mountMatchFoundScreen(this.screenLayer, projection);
    } else if (destination === 'slot-picker') {
      const projection = this.matchProjection;
      const states = projection ? statesForMatch(projection, [...this.variants.keys()]) : undefined;
      const screen = mountVariantSelectScreen({
        container: this.screenLayer,
        variants: this.variants,
        clock: options.clock,
        curtain: this.getCurtain(),
        mode: projection?.phase === 'banning' ? 'ban' : projection ? 'online-pick' : 'computer',
        states,
        showBack: !projection,
        onConfirm: (slot) => projection?.phase === 'banning' ? options.session.toggleBan(slot) : options.session.selectSlot(slot),
        onDetailOpened: () => this.matchFlowDirector?.detailOpened(),
        onDetailClosed: () => this.matchFlowDirector?.detailClosed(),
        onLocalConfirm: () => this.matchFlowDirector?.localConfirm(),
        onBack: () => void this.navigate('lobby'),
      });
      this.variantSelectScreen = screen;
      this.screenCleanup = () => screen.destroy();
    } else if (destination === 'scoreboard') {
      this.screenCleanup = mountScoreboardScreen({
        container: this.screenLayer,
        clock: options.clock,
        onBack: () => void this.navigate('lobby'),
        projection: this.matchProjection,
        variants: this.variants,
      });
    } else if (destination === 'progress') {
      const award = this.pendingProgressAward ?? this.matchProjection?.progressAward;
      if (!award) throw new Error('Progress award is unavailable.');
      const progress = mountProgressScreen(this.screenLayer, options.clock, award);
      void progress.finished.then(() => { if (this.destination === 'progress') void this.completeMatchProgressFlow(); });
      this.screenCleanup = () => progress.destroy();
    } else if (destination === 'reward') {
      const award = this.pendingProgressAward;
      if (!award?.unlockedClassIds.length) throw new Error('Class reward is unavailable.');
      const flow = createClassRewardFlow(award);
      const reward = mountClassRewardScreen(this.screenLayer, this.screenLayer, options.clock, award, flow.unlockedClassIds, flow.nextClassId, () => {
        this.pendingProgressAward = undefined; this.progressAwardMatchId = undefined; this.rewardTransitionStarted = false; this.returnToLobbyStarted = false; void this.navigate('lobby');
      });
      this.screenCleanup = () => reward.destroy();
    } else if (destination === 'prestige') {
      const prestige = this.pendingProgressAward?.prestige;
      if (prestige?.state !== 'completed') throw new Error('Prestige reward is unavailable.');
      const reward = mountPrestigeRewardScreen({
        container: this.screenLayer, clock: options.clock, prestigeCount: prestige.prestigeCount,
        onContinue: () => { void this.finishPrestigeReward(); },
      });
      this.screenCleanup = () => reward.destroy();
    } else if (destination === 'gameplay') {
      throw new Error('Gameplay requires a selected slot.');
    }
  }

  private receiveRoster(players: LobbyPlayer[], selfId: string): void {
    if (this.lobbyRosterInitialized && this.destination === 'lobby') {
      const previousIds = new Set(this.lobbyPlayers.map((player) => player.playerId));
      for (const player of players) {
        if (player.playerId !== selfId && !previousIds.has(player.playerId)) playCatalogSound('lobby-entry');
      }
    }
    this.lobbyRosterInitialized = true;
    this.lobbyPlayers = players;
    this.lobbySelfId = selfId;
    this.lobbyScreen?.updateRoster(players, selfId);
  }

  private receiveWhiteboard(message: WhiteboardServerMessage): void {
    if (message.type === 'snapshot' || message.type === 'reset') this.whiteboard = message.board;
    else if (message.type === 'operation') {
      if (this.whiteboard.operations.some((operation) => operation.id === message.operation.id)) return;
      const fresh = message.operation.sequence > this.whiteboard.sequence;
      this.whiteboard = { ...this.whiteboard, sequence: Math.max(this.whiteboard.sequence, message.operation.sequence), operations: [...this.whiteboard.operations, message.operation] };
      if (message.operation.kind === 'text') this.whiteboard.nextY = Math.max(this.whiteboard.nextY, message.operation.rowY + message.operation.rowSpan * this.whiteboard.rowHeight);
      if (fresh && this.destination === 'lobby' && (message.operation.kind === 'stroke' || (message.operation.kind === 'text' && !message.operation.system))) {
        const choices = MARKER_SOUNDS.filter((sound) => sound !== this.lastMarkerSound);
        const marker = choices[Math.floor(Math.random() * choices.length)] ?? MARKER_SOUNDS[0];
        this.lastMarkerSound = marker;
        playCatalogSound(marker);
      }
    } else if (message.type === 'trim') this.whiteboard = {
      ...this.whiteboard, top: message.top,
      operations: this.whiteboard.operations.filter((operation) => operation.kind === 'text'
        ? operation.rowY + operation.rowSpan * this.whiteboard.rowHeight > message.top
        : operation.points.some((point) => point.y >= message.top)),
    }; else if (message.type === 'prune') this.whiteboard = {
      ...this.whiteboard, operations: this.whiteboard.operations.filter((operation) => operation.sequence > message.throughSequence),
    };
    this.lobbyScreen?.receiveWhiteboard(message);
  }

  private async openGameplay(slot: SlotId): Promise<void> {
    const revision = ++this.loadRevision;
    this.lifecycle?.abort();
    this.lifecycle = new AbortController();
    const signal = this.lifecycle.signal;
    this.getCurtain().setOpenDecoration(false);
    try {
      await playStarburstWipe(this.transitionLayer, this.options.clock, async () => {
        if (revision !== this.loadRevision || signal.aborted) return;
        this.getCurtain().hideImmediately();
        this.clearScreen();
        this.destination = 'gameplay';
        await this.loadSlot(slot);
        if (revision + 1 !== this.loadRevision || signal.aborted) return;
        if (this.latestSnapshot) this.receiveSnapshot(this.latestSnapshot, Boolean(this.localMatch));
        if (this.tutorialPending) this.openTutorialSlideshow();
      }, signal);
    } catch (error) { if (!signal.aborted) this.showError(error); }
  }

  private async presentTiebreaker(projection: MatchProjection): Promise<void> {
    if (!projection.activeSlot) return;
    const signal = this.lifecycle?.signal;
    await this.getCurtain().close(signal);
    if (signal?.aborted) return;
    await waitFor(750, signal);
    if (signal?.aborted) return;
    await this.openGameplay(projection.activeSlot);
  }

  private clearScreen(): void {
    this.closeTutorialSlideshow();
    this.alertSystem?.closeAll();
    this.closeAbmLetter();
    this.screenCleanup?.();
    this.screenCleanup = undefined;
    this.lobbyScreen = undefined;
    this.variantSelectScreen = undefined;
    this.clearPresentation();
    this.screenLayer.replaceChildren?.();
  }

  private clearPresentation(): void {
    this.timeline?.cancel(true);
    this.timeline = undefined;
    this.mounted?.unmount();
    this.mounted = undefined;
    this.assetLease?.release();
    this.assetLease = undefined;
    this.activeSlot = undefined;
    this.music.leaveAbm();
  }

  private showError(error: unknown, returnTo: 'title' | 'lobby' = 'lobby'): void {
    this.clearScreen();
    this.screenCleanup = mountErrorScreen(this.screenLayer, error, () => void this.navigate(returnTo), returnTo === 'title' ? 'Return to Title' : 'Return to Lobby');
  }

  private openUniversalMenu(): void {
    if (this.destination === 'title' || this.universalMenu || !this.alertSystem) return;
    const scaleContent = this.screenLayer.querySelector<HTMLElement>('.scale-box__content');
    const background = scaleContent?.firstElementChild instanceof HTMLElement
      ? scaleContent.firstElementChild
      : this.screenLayer.firstElementChild instanceof HTMLElement ? this.screenLayer.firstElementChild : this.screenLayer;
    const mode = selectUniversalMenuMode(Boolean(this.localMatch), Boolean(this.matchProjection));
    const common = { onQuit: () => mode === 'game' ? this.quitToLobby() : void this.quitToTitle(), onClose: () => this.closeUniversalMenu(), alerts: this.alertSystem };
    const menuOptions: UniversalMenuOptions = mode === 'game' ? { mode, ...common } : {
      mode, ...common, account: this.options.session.accountState(), onAccount: () => {
        this.closeUniversalMenu();
        this.setMatchmaking(false);
        void this.navigate('account');
      }, onSetUnlockAll: async (enabled) => {
        await this.options.session.setUnlockAllClasses(enabled);
        const account = this.options.session.accountState();
        this.lobbyScreen?.setUnlockedClassCount(account.unlockedClassIds.length);
        this.lobbyScreen?.setTutorialDisabled(account.unlockAllClasses);
        this.lobbyScreen?.setTestMode(account.unlockAllClasses);
      }, onStreamerModeChange: (enabled) => this.lobbyScreen?.setStreamerMode(enabled),
    };
    this.universalMenu = mountUniversalMenu(scaleContent ?? this.screenLayer, background, this.options.clock, menuOptions);
  }

  private openAbmLetter(trigger?: HTMLElement): void {
    this.closeAbmLetter();
    const focused = trigger ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    const modal = mountAbmLetterModal(this.modalLayer, this.options.clock, focused);
    this.letterCleanup = modal.dismiss;
  }

  private closeAbmLetter(): void {
    const cleanup = this.letterCleanup;
    this.letterCleanup = undefined;
    cleanup?.();
  }

  private closeUniversalMenu(): void {
    const menu = this.universalMenu;
    this.universalMenu = undefined;
    menu?.destroy();
  }

  private async startGoogleSignIn(flow: 'title' | 'claim', name = '', successDestination?: 'account' | 'lobby'): Promise<void> {
    if (flow === 'claim' && this.knownMissionIds) {
      const account = this.options.session.accountState();
      sessionStorage.setItem('super-rps-claim-emblem-baseline', JSON.stringify({ playerId: account.playerId, missionIds: [...this.knownMissionIds] }));
    }
    const popup = window.open('', 'super-rps-google-sign-in', 'popup,width=520,height=720');
    const curtain = this.getCurtain();
    if (!popup) {
      try {
        await curtain.close(this.lifecycle?.signal);
        if (flow === 'title') await this.options.session.signInWithGoogleFromTitle(name); else await this.options.session.claimGuestWithGoogle();
      }
      catch (error) { await curtain.open(); this.showGoogleSignInError(); console.error('Google sign-in failed.', error); }
      return;
    }
    this.googleSignIn?.abort();
    const controller = new AbortController();
    this.googleSignIn = controller;
    const nonce = randomId();
    const callbackURL = googlePopupCallbackUrl('success', nonce);
    const errorCallbackURL = googlePopupCallbackUrl('error', nonce);
    try {
      await curtain.close(controller.signal);
      if (controller.signal.aborted) return;
      const authorizationUrl = flow === 'title'
        ? await this.options.session.requestGoogleSignInFromTitle(name, callbackURL, errorCallbackURL)
        : await this.options.session.requestGuestClaimWithGoogle(callbackURL, errorCallbackURL);
      popup.location.replace(authorizationUrl);
      const result = await waitForGoogleAuthPopup(popup, nonce, location.origin, controller.signal);
      if (result.result === 'error') {
        if (isExistingGoogleAccountError(result.error)) {
          await curtain.open();
          this.showExistingAccountAlert();
          return;
        }
        throw new Error('Google sign-in was not completed.');
      }
      const player = await this.options.session.finishGoogleSignIn();
      if (!player) throw new Error('Google sign-in completed without a player session.');
      if (this.options.session.hasPendingGoogleName()) this.queueGoogleSignupEmblemAlert();
      this.playerName = player.displayName;
      await this.navigate(successDestination ?? (flow === 'claim' ? 'account' : 'lobby'));
      this.showPendingGoogleName();
    } catch (error) {
      if (!controller.signal.aborted) {
        await curtain.open();
        this.showGoogleSignInError();
        console.error('Google sign-in failed.', error);
      }
    } finally {
      if (!popup.closed) popup.close();
      if (this.googleSignIn === controller) this.googleSignIn = undefined;
    }
  }

  private async confirmGoogleDeletion(): Promise<void> {
    const popup = window.open('', 'super-rps-google-deletion', 'popup,width=520,height=720');
    if (!popup) throw new Error('Allow popups to confirm with Google.');
    const nonce = randomId();
    const controller = new AbortController();
    try {
      const url = await this.options.session.requestGoogleDeletion(nonce);
      popup.location.replace(url);
      const result = await waitForGoogleAuthPopup(popup, nonce, location.origin, controller.signal);
      if (result.result !== 'success') throw new Error('Google account was not confirmed.');
    } finally { if (!popup.closed) popup.close(); controller.abort(); }
  }

  private showPendingGoogleName(): void {
    if (this.destination !== 'lobby' || !this.alertSystem || !this.options.session.hasPendingGoogleName()) return;
    void showGuestNameDialog(this.alertSystem, this.options.clock, {
      mode: 'google',
      save: async (name) => {
        const player = await this.options.session.confirmGoogleName(name);
        this.playerName = player.displayName;
        this.lobbyScreen?.updateRoster(this.lobbyPlayers, this.lobbySelfId);
      },
    }).then((name) => {
      if (!name || this.destination !== 'lobby') return;
      void this.navigate('lobby', false);
    });
  }

  private queueGoogleSignupEmblemAlert(): void {
    this.emblemPlayerId = this.options.session.accountState().playerId;
    this.knownMissionIds = new Set(this.knownMissionIds ?? []);
    this.knownMissionIds.delete('claim-account');
  }

  private showExistingAccountAlert(): void {
    this.alertSystem?.show({
      ariaLabel: 'Account already exists',
      geometry: STANDARD_CONFIRMATION_GEOMETRY,
      content: 'Account already exists.',
      dismissible: true,
      actions: [],
    });
  }

  private showGoogleSignInError(): void {
    this.alertSystem?.show({
      ariaLabel: 'Google sign-in failed',
      geometry: STANDARD_CONFIRMATION_GEOMETRY,
      content: 'Google sign-in failed. Please try again.',
      dismissible: true,
      actions: [],
    });
  }

  private async quitToTitle(): Promise<void> {
    const wasInMatch = Boolean(this.matchProjection) || this.destination === 'gameplay' || this.destination === 'match-found';
    this.setMatchmaking(false);
    if (this.localMatch) { this.localMatch.destroy(); this.localMatch = undefined; }
    else if (wasInMatch) this.options.session.leaveMatch();
    this.options.session.disconnectOnline();
    this.closeUniversalMenu();
    this.latestSnapshot = undefined;
    this.matchFlowDirector?.cancel();
    void this.navigate('title');
  }

  private quitToLobby(): void {
    this.closeUniversalMenu();
    this.finishReturnToLobby();
  }

  private async logOutToTitle(): Promise<void> {
    try { await this.options.session.signOut(); }
    catch (error) { this.showError(error); return; }
    this.playerName = '';
    void this.navigate('title');
  }

  private async returnFromAccount(): Promise<void> {
    try { await this.options.session.refreshOnlineIdentity(); }
    catch (error) { this.showError(error); return; }
    void this.navigate('lobby');
  }

  private get options(): AppControllerOptions {
    if (!isControllerOptions(this.optionsOrRegistry)) throw new Error('Full shell options were not supplied.');
    return this.optionsOrRegistry;
  }

  private getCurtain(): CurtainWipe {
    return this.curtain ??= new CurtainWipe(this.transitionLayer, this.options.clock);
  }

  private get matchProjection(): MatchProjection | undefined {
    return isMatchProjection(this.latestSnapshot?.projection) ? this.latestSnapshot.projection : undefined;
  }

  private setMatchmaking(active: boolean): void {
    if (this.matchmakingActive === active) return;
    this.matchmakingActive = active;
    this.lobbyScreen?.setMatchmaking(active);
    if (active) this.options.session.startMatchmaking();
    else this.options.session.cancelMatchmaking();
  }

  private async startPractice(): Promise<void> {
    const grant = await this.authorizeLocalMatch('computer');
    if (grant === false) return;
    this.localMatchAwardMode = 'computer';
    this.localMatchGrant = grant;
    this.pendingProgressAward = undefined;
    this.progressAwardMatchId = undefined; this.rewardTransitionStarted = false;
    this.tutorialPending = false;
    this.closeTutorialSlideshow();
    this.music.preparePracticeAbm();
    this.setMatchmaking(false);
    this.latestSnapshot = undefined;
    this.matchFlowDirector?.cancel();
    this.options.session.setLobbyPresence('playing-computer');
    this.localMatch?.destroy();
    this.localMatch = new LocalAbmMatch({
      playerName: this.playerName,
      playerLevel: this.options.session.accountState().level,
      playerTestMode: this.options.session.accountState().unlockAllClasses,
      playerPrestigeCount: this.options.session.accountState().prestigeCount,
      playerEmblem: this.options.session.accountState().equippedEmblem,
      customEmblem: this.options.session.accountState().customEmblem,
      ...(grant ? { matchId: grant.receipt } : {}),
      unlockedClassIds: this.options.session.accountState().unlockedClassIds,
      publish: (snapshot) => this.receiveSnapshot(snapshot, true),
    });
    this.localMatch.start();
  }

  private async startTutorial(): Promise<void> {
    const grant = await this.authorizeLocalMatch('tutorial');
    if (grant === false) return;
    this.localMatchAwardMode = 'tutorial';
    this.localMatchGrant = grant;
    this.pendingProgressAward = undefined;
    this.progressAwardMatchId = undefined; this.rewardTransitionStarted = false;
    this.setMatchmaking(false);
    this.latestSnapshot = undefined;
    this.matchFlowDirector?.cancel();
    this.options.session.setLobbyPresence('playing-computer');
    this.localMatch?.destroy();
    this.tutorialPending = true;
    this.localMatch = new LocalAbmMatch({
      playerName: this.playerName,
      playerLevel: this.options.session.accountState().level,
      playerTestMode: this.options.session.accountState().unlockAllClasses,
      playerPrestigeCount: this.options.session.accountState().prestigeCount,
      playerEmblem: this.options.session.accountState().equippedEmblem,
      customEmblem: this.options.session.accountState().customEmblem,
      ...(grant ? { matchId: grant.receipt } : {}),
      startingClasses: { p1: 'lucky', p2: 'lucky' },
      unlockedClassIds: this.options.session.accountState().unlockedClassIds,
      tutorial: { onEnding: (ending, omitIntro) => this.openTutorialEnding(ending, omitIntro) },
      publish: (snapshot) => this.receiveSnapshot(snapshot, true),
    });
    this.localMatch.start();
  }

  private async authorizeLocalMatch(kind: LocalMatchKind): Promise<LocalMatchGrant | undefined | false> {
    const revision = ++this.localMatchStartRevision;
    try {
      const grant = await this.options.session.beginLocalMatch(kind);
      return revision === this.localMatchStartRevision ? grant : false;
    } catch {
      if (revision !== this.localMatchStartRevision) return false;
      this.showLocalRewardNotice('Server unavailable. This match will not award XP.');
      return undefined;
    }
  }

  private showLocalRewardNotice(message: string): void {
    this.localRewardNotice?.remove();
    const notice = document.createElement('p');
    notice.className = 'local-reward-notice'; notice.textContent = message;
    this.modalLayer.append(notice); this.localRewardNotice = notice;
    setTimeout(() => { if (this.localRewardNotice === notice) this.localRewardNotice = undefined; notice.remove(); }, 5_000);
  }

  private openTutorialSlideshow(): void {
    if (!this.tutorialPending || this.tutorialSlideshow) return;
    this.tutorialPending = false;
    this.tutorialSlideshow = mountTutorialSlideshow(
      this.modalLayer,
      this.screenLayer,
      this.options.clock,
      ABM_TUTORIAL_SLIDES,
      () => { this.tutorialSlideshow = undefined; },
    );
  }

  private openTutorialEnding(ending: TutorialEnding, omitIntro = false): void {
    this.closeTutorialSlideshow();
    this.tutorialSlideshow = mountTutorialSlideshow(
      this.modalLayer, this.screenLayer, this.options.clock, [tutorialEndingSlide(ending, omitIntro)],
      () => { this.tutorialSlideshow = undefined; this.localMatch?.continueAfterTutorialEnding(ending); },
    );
  }

  private closeTutorialSlideshow(): void {
    const slideshow = this.tutorialSlideshow;
    this.tutorialSlideshow = undefined;
    slideshow?.destroy();
  }

  private async syncMatchScreen(projection: MatchProjection): Promise<void> {
    if (projection.phase === 'match-found') {
      this.matchmakingActive = false;
      if (this.destination !== 'match-found') {
        this.music.enterOnlineMatchFound();
        const stingStartedAt = performance.now();
        playCatalogSound('match-found');
        await this.navigate('match-found');
        // The sting begins with the wipe. Hold the revealed screen only for
        // whatever audible time remains after the actual curtain animation.
        const remainingStingMs = Math.max(0, MATCH_FOUND_SOUND_MS - (performance.now() - stingStartedAt));
        await waitFor(remainingStingMs, this.lifecycle?.signal);
      }
      return;
    }
    if (projection.phase === 'selecting') {
      if (this.destination === 'slot-picker') {
        this.variantSelectScreen?.update(statesForMatch(projection, [...this.variants.keys()]));
        return;
      }
      await this.navigate('slot-picker');
      return;
    }
    if (projection.phase === 'banning') {
      if (this.destination === 'slot-picker') return;
      await this.navigate('slot-picker'); return;
    }
    if (projection.phase === 'scoreboard' || projection.phase === 'final-scoreboard') {
      if (this.destination !== 'scoreboard') await this.navigate('scoreboard');
      return;
    }
    if (projection.phase === 'playing' && projection.activeSlot) {
      if (this.destination !== 'gameplay' || this.activeSlot !== projection.activeSlot) await this.openGameplay(projection.activeSlot);
      return;
    }
    if (projection.phase === 'complete' && this.destination !== 'lobby') {
      if (projection.completionReason === 'disconnect' && !this.terminalCleanup) {
        this.modalCleanup?.();
        this.modalCleanup = undefined;
        this.terminalCleanup = mountDisconnectResult(
          this.modalLayer, this.options.clock, projection.winner === projection.self,
          () => this.returnToLobbyFromMatch(),
        );
      }
    }
  }

  private prepareProgressAward(snapshot: ServerSnapshot, local: boolean): void {
    const projection = isMatchProjection(snapshot.projection) ? snapshot.projection : undefined;
    if (!projection || projection.phase !== 'complete' || projection.completionReason === 'disconnect') return;
    if (this.progressAwardMatchId === snapshot.matchId) return;
    if (local && (this.localMatchAwardMode === 'none' || !this.localMatch)) return;
    this.progressAwardMatchId = snapshot.matchId;
    if (projection.progressAward) { this.installProgressAward(snapshot, projection.progressAward); return; }
    if (!local) return;
    const receipt = this.localMatchGrant?.receipt;
    if (!receipt) return;
    if (this.localMatchAwardMode === 'tutorial') {
      void this.options.session.awardTutorialMatch(receipt, projection.winner === projection.self ? 'win' : 'loss')
        .then((award) => { if (this.latestSnapshot?.matchId === snapshot.matchId) this.installProgressAward(snapshot, award); })
        .catch((error) => this.showError(error));
      return;
    }
    const abm = projection.variant as AbmProjection | undefined;
    void this.options.session.awardComputerMatch(receipt, projection.winner === projection.self ? 'win' : 'loss', abm?.roundWinningClassIds?.[projection.self])
      .then((award) => { if (this.latestSnapshot?.matchId === snapshot.matchId) this.installProgressAward(snapshot, award); })
      .catch((error) => this.showError(error));
  }

  private installProgressAward(snapshot: ServerSnapshot, award: ProgressAward): void {
    this.pendingProgressAward = award;
    this.options.session.applyProgressAward(award);
    if (this.mounted && this.latestSnapshot?.matchId === snapshot.matchId) {
      this.mounted.render(variantProjection(snapshot.projection), snapshot.events, snapshot.serverTime, award);
    }
  }

  private async completeMatchProgressFlow(): Promise<void> {
    if (this.rewardTransitionStarted) return;
    const award = this.pendingProgressAward;
    if (!award) return;
    this.rewardTransitionStarted = true;
    const reward = progressRewardDestination(award, this.options.session.accountState().prestigeCount);
    if (reward === 'prestige') {
      await this.openRewardScreen('prestige', true);
      return;
    }
    if (reward === 'lobby') { this.finishReturnToLobby(); return; }
    await this.openClassRewards(true);
  }

  private async openClassRewards(releaseMatch: boolean): Promise<void> {
    await this.openRewardScreen('reward', releaseMatch);
  }

  private async openRewardScreen(destination: 'reward' | 'prestige', releaseMatch: boolean): Promise<void> {
    const curtain = this.getCurtain(); const signal = this.lifecycle?.signal;
    try {
      await curtain.close(signal);
      if (signal?.aborted) return;
      await waitFor(beats(1), signal);
      if (signal?.aborted) return;
      if (releaseMatch) this.releaseCompletedMatch();
      this.clearScreen();
      this.destination = destination;
      this.lifecycle = new AbortController();
      curtain.setOpenDecoration(true);
      curtain.setDecorationForeground(true);
      this.mountDestination(destination);
      await curtain.open(this.lifecycle.signal);
      if (destination === 'reward' && !this.lifecycle.signal.aborted) playCatalogSound('unlock-jingle');
    } catch (error) { if (!signal?.aborted) this.showError(error); }
  }

  private async finishPrestigeReward(): Promise<void> {
    try { await this.options.session.refreshOnlineIdentity(); }
    catch (error) { this.showError(error); return; }
    this.pendingProgressAward = undefined;
    this.progressAwardMatchId = undefined;
    this.rewardTransitionStarted = false;
    this.returnToLobbyStarted = false;
    void this.navigate('lobby');
  }

  private releaseCompletedMatch(): void {
    if (this.localMatch) {
      this.localMatch.destroy(); this.localMatch = undefined; this.localMatchAwardMode = 'none';
      this.localMatchGrant = undefined;
      this.options.session.setLobbyPresence('idle');
    } else this.options.session.leaveMatch();
    this.latestSnapshot = undefined; this.matchFlowDirector?.cancel();
  }

  private async returnToLobbyFromMatch(): Promise<void> {
    if (this.returnToLobbyStarted) return;
    this.returnToLobbyStarted = true;
    this.terminalCleanup?.();
    this.terminalCleanup = undefined;
    let award = this.matchProjection?.progressAward;
    if (this.localMatch && this.localMatchAwardMode !== 'none' && this.matchProjection?.phase === 'complete') {
      try {
        award = this.pendingProgressAward;
        const receipt = this.localMatchGrant?.receipt;
        if (!award && receipt && this.localMatchAwardMode === 'tutorial') {
          award = await this.options.session.awardTutorialMatch(
            receipt,
            this.matchProjection.winner === this.matchProjection.self ? 'win' : 'loss',
          );
        } else if (!award && receipt) {
          award = await this.options.session.awardComputerMatch(
            receipt,
            this.matchProjection.winner === this.matchProjection.self ? 'win' : 'loss',
            (this.matchProjection.variant as AbmProjection | undefined)?.roundWinningClassIds?.[this.matchProjection.self],
          );
        }
      } catch (error) { this.returnToLobbyStarted = false; this.showError(error); return; }
    }
    if (award) {
      this.options.session.applyProgressAward(award);
      this.pendingProgressAward = award;
      void this.navigate('progress');
      return;
    }
    this.finishReturnToLobby();
  }

  private finishReturnToLobby(): void {
    this.releaseCompletedMatch();
    this.pendingProgressAward = undefined;
    this.progressAwardMatchId = undefined; this.rewardTransitionStarted = false;
    this.returnToLobbyStarted = false;
    void this.navigate('lobby');
  }
}

export function completedEmblemMissionIds(missions: readonly EmblemMissionStatus[]): Set<string> {
  return new Set(missions.filter((mission) => mission.completed).map((mission) => mission.id));
}

export function newEmblemMissionAlerts(previous: ReadonlySet<string>, missions: readonly EmblemMissionStatus[]): EmblemMissionStatus[] {
  return missions.filter((mission) => mission.completed && !previous.has(mission.id)
    && (mission.rewardKind === 'emblem' || mission.rewardKind === 'placement-emblem' || mission.rewardKind === 'feature'));
}

export function shouldShowClassRewards(award: ProgressAward, prestigeCount: number): boolean {
  return prestigeCount === 0 && award.unlockedClassIds.length > 0;
}

export function progressRewardDestination(award: ProgressAward, prestigeCount: number): 'prestige' | 'reward' | 'lobby' {
  if (award.prestige?.state === 'completed') return 'prestige';
  return shouldShowClassRewards(award, prestigeCount) ? 'reward' : 'lobby';
}

function isControllerOptions(value: AppControllerOptions | PresentationRegistry): value is AppControllerOptions {
  return 'clock' in value && 'season' in value && 'session' in value;
}

export function isTutorialMoveCommand(value: unknown): boolean {
  return typeof value === 'object' && value !== null && (value as { type?: unknown }).type === 'choose-move';
}

function createLayers(container: HTMLElement): { screen: HTMLElement; modal: HTMLElement; transition: HTMLElement } {
  const screen = document.createElement('div');
  screen.className = 'presentation-layer presentation-screen-layer';
  const modal = document.createElement('div');
  modal.className = 'presentation-layer presentation-modal-layer';
  const transition = document.createElement('div');
  transition.className = 'presentation-layer presentation-transition-layer';
  container.replaceChildren(screen, modal, transition);
  return { screen, modal, transition };
}

function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

function waitFor(milliseconds: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(done, milliseconds);
    signal?.addEventListener('abort', done, { once: true });
    function done() { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve(); }
  });
}

export const GOOGLE_AUTH_POPUP_MESSAGE = 'super-rps-google-auth-complete';
type GoogleAuthPopupResult = 'success' | 'error';
interface GoogleAuthPopupMessage { type: typeof GOOGLE_AUTH_POPUP_MESSAGE; nonce: string; result: GoogleAuthPopupResult; error?: string }

const EXISTING_GOOGLE_ACCOUNT_ERRORS = new Set(['account_not_linked', 'account_already_linked_to_different_user']);

export function isExistingGoogleAccountError(error: string | undefined): boolean {
  return error !== undefined && EXISTING_GOOGLE_ACCOUNT_ERRORS.has(error);
}

export function googlePopupCallbackUrl(result: GoogleAuthPopupResult, nonce: string): string {
  const url = new URL('/auth-complete.html', location.origin);
  url.searchParams.set('result', result);
  url.searchParams.set('nonce', nonce);
  return url.toString();
}

export function isGoogleAuthPopupMessage(event: MessageEvent, popup: Window, nonce: string, origin: string):
  event is MessageEvent<GoogleAuthPopupMessage> {
  const data: unknown = event.data;
  return event.origin === origin && event.source === popup && typeof data === 'object' && data !== null
    && (data as { type?: unknown }).type === GOOGLE_AUTH_POPUP_MESSAGE
    && (data as { nonce?: unknown }).nonce === nonce
    && ((data as { result?: unknown }).result === 'success' || (data as { result?: unknown }).result === 'error')
    && ((data as { error?: unknown }).error === undefined || typeof (data as { error?: unknown }).error === 'string');
}

function waitForGoogleAuthPopup(popup: Window, nonce: string, origin: string, signal: AbortSignal): Promise<Pick<GoogleAuthPopupMessage, 'result' | 'error'>> {
  return new Promise((resolve, reject) => {
    let closeTimer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = () => {
      window.removeEventListener('message', onMessage);
      signal.removeEventListener('abort', onAbort);
      clearInterval(closedPoll);
      if (closeTimer) clearTimeout(closeTimer);
    };
    const finish = (result: Pick<GoogleAuthPopupMessage, 'result' | 'error'>) => { cleanup(); resolve(result); };
    const onMessage = (event: MessageEvent) => { if (isGoogleAuthPopupMessage(event, popup, nonce, origin)) finish({ result: event.data.result, error: event.data.error }); };
    const onAbort = () => { cleanup(); reject(new DOMException('Google sign-in cancelled.', 'AbortError')); };
    const closedPoll = setInterval(() => {
      if (!popup.closed || closeTimer) return;
      closeTimer = setTimeout(() => { cleanup(); reject(new Error('Google sign-in window was closed.')); }, 250);
    }, 250);
    window.addEventListener('message', onMessage);
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
  });
}

function isMatchProjection(value: unknown): value is MatchProjection {
  return typeof value === 'object' && value !== null && 'phase' in value && 'players' in value && 'self' in value;
}

function variantProjection(projection: unknown): unknown {
  return isMatchProjection(projection) ? projection.variant : projection;
}
