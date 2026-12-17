import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { resetFreeMessagesIfExpired } from "@/lib/reset-free-messages";
import {
  findComparePlayers,
  findMentionedPlayers,
  findMentionedTeamCodes,
  formatRequestedPlayersContext,
  buildComparisonPool,
  formatComparisonFactsContext,
  injectRequestedPlayers,
  injectSquadPlayers,
  isPlayerCompareQuery,
  type ChatPlayerRow,
} from "@/lib/chat-player-filter";
import { fplPhotoUrlFromElement, type FplPhotoRow } from "@/lib/fpl-player-photo";
import {
  formatTransferWindowContext,
  getTransferWindowStatus,
} from "@/lib/fpl-transfer-window";
import { getChatFormattingRules } from "@/lib/chat-message-format";
import { getChatModelProfile } from "@/lib/chat-model-profile";
import {
  filterUpcomingFixtures,
  formatAdviceGameweekNote,
  formatCurrentGwFixtureStatus,
  formatPlanningGwFixtureStatus,
  fplLiveFetchOptions,
  parseAdviceGameweekFromMessage,
  resolveFplGameweekContext,
} from "@/lib/fpl-gw-live-status";
import { countFormSampleGameweeks, formFieldChatExplanation } from "@/lib/fpl-form-copy";
import {
  buildTeamStackPlayerPool,
  formatTeamStackFactsContext,
  isTeamStackQuery,
} from "@/lib/chat-team-stacks";
import { getRedditContext } from "@/lib/reddit-context";
import { isSiteOwner } from "@/lib/god-mode";
import {
  CONVERSATIONAL_PROMPT_RULES,
  getConversationalReply,
  isConversationalMessage,
} from "@/lib/chat-conversational";
import {
  expandAffirmativeFollowUpIfNeeded,
  FOLLOW_UP_ACCEPTANCE_RULES,
  isAffirmativeFollowUp,
} from "@/lib/chat-follow-up";
import {
  appendDifyStreamAnswer,
  postProcessAssistantAnswer,
} from "@/lib/chat-assistant-output";
import {
  CHAT_FPL_TRANSFER_REPLACEMENT_RULES,
  CHAT_SQUAD_OWNERSHIP_RULES,
} from "@/lib/chat-fpl-rules";
import { enforceSquadOwnershipOnAnswer } from "@/lib/chat-squad-response-guard";
import {
  formatDefconLeaderboardFacts,
  isDefconQuery,
} from "@/lib/chat-defcon-facts";
import {
  buildFplTeamContext,
  persistFplTeamIdForUser,
  resolveFplTeamIdForChat,
} from "@/lib/chat-fpl-team-context";
import {
  buildNoTeamIdPromptNotice,
  buildPastedSquadPromptNotice,
  CHAT_NO_UPLOADS_RULES,
  looksLikePastedFplSquad,
} from "@/lib/chat-team-id-guidance";
import {
  CHAT_ABUSE_HANDLING_RULES,
  prepareUserMessageForModel,
} from "@/lib/chat-abuse-handling";
import { getTransferReplacementFactsForChat } from "@/lib/chat-transfer-envelope";
import { formatSquadOwnershipGuard } from "@/lib/chat-squad-sell-guard";
import { formatDecisionContextBlock, type FplDecisionSource } from "@/lib/chat-decision-context";
export const runtime = "nodejs";
export const maxDuration = 120;

export async function POST(request: Request) {
  try {
    const session = await auth();

    if (!session || !session.user?.email) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { message, conversationId } = await request.json();

    if (!message) {
      return NextResponse.json({ error: "Message is required" }, { status: 400 });
    }

    const chatModelProfile = getChatModelProfile();

    // Get user with usage tracking and subscription
    const user = await prisma.user.findUnique({
      where: { email: session.user.email },
      include: {
        usageTracking: {
          orderBy: { id: 'desc' },
          take: 1,
        },
        subscriptions: {
          take: 1,
          orderBy: { id: 'desc' }
        },
      },
    });

    if (!user) {
      return NextResponse.json({ error: "User not found" }, { status: 404 });
    }

    const plan = user.subscriptions[0]?.plan.toLowerCase() || 'free';
    const isFree = plan === 'free';
    const now = new Date();
    const currentMonth = now.getMonth() + 1;
    const currentYear = now.getFullYear();

    let usage = user.usageTracking[0];

    if (isFree) {
      // Free tier: lifetime allowance — never create a new monthly row
      if (!usage) {
        usage = await prisma.usageTracking.create({
          data: {
            user_id: user.id,
            month: currentMonth,
            year: currentYear,
            messages_used: 0,
            messages_limit: 20,
          },
        });
        console.log(`Created lifetime usage tracking for free user ${user.id}`);
      }
    } else {
      // Paid tier: monthly allowance — create a fresh row each new month
      if (!usage || usage.month !== currentMonth || usage.year !== currentYear) {
        let messagesLimit = 100;
        if (plan === 'elite') messagesLimit = 500;
        else if (plan === 'vip') messagesLimit = 999999;
        // Admin plan or role='admin' = site owner, bypasses metering. Without
        // this line every new month silently reset the row to 100, which is
        // why the owner's limit kept "reverting to 100" every renewal.
        if (plan === 'admin' || user.role === 'admin') messagesLimit = 999999;

        usage = await prisma.usageTracking.create({
          data: {
            user_id: user.id,
            month: currentMonth,
            year: currentYear,
            messages_used: 0,
            messages_limit: messagesLimit,
          },
        });
        console.log(`Created monthly usage tracking for paid user ${user.id}: plan=${plan}, limit=${messagesLimit}`);
      }
    }
    
    const userFirstName = user.name?.split(' ')[0] || "there";
    const preparedUserMessage = await prepareUserMessageForModel(
      message,
      conversationId,
      userFirstName,
    );
    let modelUserMessage = preparedUserMessage.modelMessage;
    let followUpTransferQuery: string | null = null;
    let followUpFocusPlayer: ChatPlayerRow | null = null;
    const resolvedFplTeam = await resolveFplTeamIdForChat({
      userFplTeamId: user.fpl_team_id,
      message: modelUserMessage,
      conversationId,
    });

    // Admins bypass the meter entirely regardless of what the row says. This
    // is belt-and-braces against any legacy row still carrying an old limit.
    const isOwner = isSiteOwner(session.user.email);
    const isAdmin = isOwner || plan === 'admin' || user.role === 'admin';

    // Check message limit
    if (!isAdmin && usage.messages_used >= usage.messages_limit) {
      return NextResponse.json(
        { error: "Message limit reached. Please upgrade your plan." },
        { status: 403 }
      );
    }

    if (isConversationalMessage(message)) {
      const reply = getConversationalReply(message, userFirstName);
      const enc = new TextEncoder();
      const stream = new ReadableStream({
        async start(ctrl) {
          const send = (obj: object) =>
            ctrl.enqueue(enc.encode(`data: ${JSON.stringify(obj)}\n\n`));
          try {
            send({ type: "chunk", text: reply });
            await prisma.usageTracking.update({
              where: { id: usage.id },
              data: { messages_used: usage.messages_used + 1 },
            });

            let conversation = conversationId
              ? await prisma.conversation.findUnique({ where: { id: conversationId } })
              : null;
            if (!conversation) {
              conversation = await prisma.conversation.create({
                data: { user_id: user.id, title: message.slice(0, 80) },
              });
            }

            await prisma.message.create({
              data: { conversation_id: conversation.id, role: "user", content: message },
            });
            const assistantMessage = await prisma.message.create({
              data: {
                conversation_id: conversation.id,
                role: "assistant",
                content: reply,
              },
            });

            send({
              type: "done",
              conversation_id: conversation.id,
              assistant_message_id: assistantMessage.id,
              messages_used: usage.messages_used + 1,
              messages_limit: usage.messages_limit,
              ...(chatModelProfile === "structured" ? { content: reply } : {}),
            });
          } catch (err) {
            console.error("Conversational reply error:", err);
            send({ type: "error", message: "Something went wrong. Please try again." });
          } finally {
            ctrl.close();
          }
        },
      });

      return new Response(stream, {
        headers: {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no",
        },
      });
    }

    // Fetch Reddit context + FPL data in parallel
    const redditContext = await getRedditContext();

    let fplContext = "";
    let photoRowsForFix: FplPhotoRow[] = [];
    let allPlayers: ChatPlayerRow[] = [];
    let squadElementIds: number[] = [];
    let squadWebNames: string[] = [];
    let defconFactsContext = "";
    let decisionSource: FplDecisionSource | null = null;
    let planningEventId = 1;
    let unlimitedTransfers = false;
    try {
      // Fetch both bootstrap data and fixtures
      const [fplResponse, fixturesResponse] = await Promise.all([
        fetch("https://fantasy.premierleague.com/api/bootstrap-static/", fplLiveFetchOptions()),
        fetch("https://fantasy.premierleague.com/api/fixtures/", fplLiveFetchOptions()),
      ]);
      
      if (fplResponse.ok && fixturesResponse.ok) {
        const fplData = await fplResponse.json();
        const fixturesData = await fixturesResponse.json();

        // Full player list for post-processing model output (correct headshot URLs + alt matching)
        photoRowsForFix = (fplData.elements || []).map((p: any) => ({
          web_name: p.web_name,
          first_name: p.first_name,
          second_name: p.second_name,
          photoUrl: fplPhotoUrlFromElement(p.photo, p.code),
        }));
        
        // Extract key data
        const events = fplData.events ?? [];
        const gwContext = resolveFplGameweekContext(events, fixturesData);
        const currentGameweek = gwContext.currentEvent;
        const nextGameweek = gwContext.nextEvent;
        const currentGW = gwContext.currentGwId;
        const planningGwId = gwContext.planningGwId;
        const adviceGwId = parseAdviceGameweekFromMessage(message, planningGwId);
        const transferStatus = getTransferWindowStatus(events);
        unlimitedTransfers = transferStatus.unlimitedTransfersActive;
        planningEventId = transferStatus.transferPlanningGameweek?.id ?? planningGwId;
        const transferWindowContext = formatTransferWindowContext(transferStatus);
        
        // Get ALL players first
        allPlayers = fplData.elements?.map((p: any) => {
          const team = fplData.teams?.find((t: any) => t.id === p.team);
          const position = fplData.element_types?.find((pt: any) => pt.id === p.element_type);
          const photoUrl = fplPhotoUrlFromElement(p.photo, p.code);
          const clubLabel = team ? `${team.name} (${team.short_name})` : "";
          const injuryNews = p.news ? `[${p.news}]` : '';
            return {
            formatted: `${p.web_name}|${p.first_name} ${p.second_name}|${clubLabel}|${position?.singular_name_short}|£${(p.now_cost / 10).toFixed(1)}m|${p.total_points}pts|GWpts:${p.event_points ?? 0}|${p.form}form|${p.points_per_game}ppg|${p.selected_by_percent}%own|TI_GW:${p.transfers_in_event}|TO_GW:${p.transfers_out_event}|TI_Total:${p.transfers_in}|TO_Total:${p.transfers_out}|${p.minutes}min|xPNext:${p.ep_next}|xPThis:${p.ep_this}|G:${p.goals_scored}|A:${p.assists}|CS:${p.clean_sheets}|xG:${p.expected_goals}|xA:${p.expected_assists}|xGI:${p.expected_goal_involvements}|xGC:${p.expected_goals_conceded}|Bonus:${p.bonus}|BPS:${p.bps}|ICT:${p.ict_index}|Inf:${p.influence}|Cre:${p.creativity}|Thr:${p.threat}|YC:${p.yellow_cards}|RC:${p.red_cards}|Saves:${p.saves}|Pens:${p.penalties_saved}|PensMissed:${p.penalties_missed}|DC:${p.defensive_contribution ?? 0}|DC90:${p.defensive_contribution_per_90 ?? 0}|CBIT:${(p.clearances_blocks_interceptions ?? 0) + (p.tackles ?? 0)}|${p.status}|${p.chance_of_playing_next_round || 100}%fit${injuryNews}|${photoUrl}`,
            rawData: p,
            team: team?.short_name,
            position: position?.singular_name_short
          };
        }) || [];

        // Fetch user's personal FPL team data before filtering so squad players
        // are always included in the player rows sent to the model.
        let userTeamContext = "";
        squadElementIds = [];
        squadWebNames = [];
        if (resolvedFplTeam.teamId) {
          const teamCtx = await buildFplTeamContext(
            resolvedFplTeam.teamId,
            fplData,
            fixturesData,
            currentGW,
            resolvedFplTeam.source,
          );
          userTeamContext = teamCtx.context;
          squadElementIds = teamCtx.squadElementIds;
          squadWebNames = teamCtx.squadWebNames;
          decisionSource = teamCtx.decisionSource;
          if (resolvedFplTeam.persistTeamId && teamCtx.context) {
            await persistFplTeamIdForUser(user.id, resolvedFplTeam.persistTeamId);
          }
        }

        if (isAffirmativeFollowUp(message) && conversationId) {
          const followUp = await expandAffirmativeFollowUpIfNeeded(
            message,
            preparedUserMessage.modelMessage,
            conversationId,
            allPlayers,
            squadElementIds,
          );
          if (followUp) {
            modelUserMessage = followUp.modelMessage;
            followUpTransferQuery = followUp.transferQueryMessage;
            followUpFocusPlayer = followUp.focusPlayer;
          }
        }

        // Smart filtering based on question keywords
        const messageLower = message.toLowerCase();
        let filteredPlayers: ChatPlayerRow[] = allPlayers;
        let filterNote = "";

        const isNewsletterMode = (
          messageLower.includes('preview report') ||
          messageLower.includes('newsletter') ||
          messageLower.includes('preview') ||
          messageLower.includes('executive summary') ||
          (messageLower.includes('double gameweek') && messageLower.includes('differential') && messageLower.includes('captain'))
        );

        const mentionedPlayers = isNewsletterMode
          ? []
          : findMentionedPlayers(message, allPlayers, squadElementIds);
        const comparePlayers = isNewsletterMode
          ? []
          : findComparePlayers(message, allPlayers);
        const threadPinned = followUpFocusPlayer ? [followUpFocusPlayer] : [];
        const requestedPlayers = [
          ...comparePlayers,
          ...threadPinned,
          ...mentionedPlayers.filter(
            (p) =>
              !comparePlayers.some((c) => c.rawData.id === p.rawData.id) &&
              !threadPinned.some((t) => t.rawData.id === p.rawData.id),
          ),
        ];
        const mentionedTeamCodes = findMentionedTeamCodes(message, fplData.teams ?? []);

        if (isNewsletterMode) {
          // For broad reports, send only the top 80 most relevant players to leave
          // room for a long structured response and avoid hitting model token limits.
          filteredPlayers = allPlayers
            .filter(p =>
              p.rawData.total_points > 30 ||
              parseFloat(p.rawData.form) > 5.0 ||
              parseFloat(p.rawData.selected_by_percent) > 15
            )
            .sort((a, b) => b.rawData.total_points - a.rawData.total_points)
            .slice(0, 80);
          filterNote = `Newsletter/preview mode: top 80 players by relevance (points, form, ownership)`;
        }
        else if (isPlayerCompareQuery(message) && requestedPlayers.length > 0) {
          filteredPlayers = [
            ...requestedPlayers,
            ...allPlayers
              .filter((p) => !requestedPlayers.some((r) => r.rawData.id === p.rawData.id))
              .sort((a, b) => b.rawData.total_points - a.rawData.total_points)
              .slice(0, 80),
          ];
          filterNote = `Player comparison mode: ${requestedPlayers.map((p) => p.rawData.web_name).join(" vs ")}`;
        }
        else if (requestedPlayers.length > 0 && requestedPlayers.length <= 8) {
          // User asked about specific players - send those + top alternatives
          filteredPlayers = [
            ...requestedPlayers,
            ...allPlayers
              .filter((p) => !requestedPlayers.some((r) => r.rawData.id === p.rawData.id))
              .sort((a, b) => b.rawData.total_points - a.rawData.total_points)
              .slice(0, 100)
          ];
          filterNote = `Focused on mentioned players plus top alternatives`;
        }
        else if (
          mentionedTeamCodes.length > 0 &&
          (messageLower.includes("squad") || messageLower.includes("team") || mentionedTeamCodes.length === 1)
        ) {
          filteredPlayers = allPlayers.filter((p) => mentionedTeamCodes.includes(p.team ?? ""));
          filterNote = `Showing ${mentionedTeamCodes.join(", ")} squad players`;
        }
        else if (messageLower.includes('differential') || messageLower.includes('under the radar') || messageLower.includes('hidden gem')) {
          // Differentials: Low ownership (<12%), decent form, playing regularly
          filteredPlayers = allPlayers.filter(p => 
            parseFloat(p.rawData.selected_by_percent) < 12 &&
            parseFloat(p.rawData.form) > 3.0 &&
            p.rawData.minutes > 200
          ).slice(0, 150);
          filterNote = `Showing players with <12% ownership, good form, and regular minutes`;
        }
        else if (messageLower.includes('premium') || messageLower.includes('expensive') || messageLower.includes('high price')) {
          // Premium players: £9.0m+
          filteredPlayers = allPlayers.filter(p => p.rawData.now_cost >= 90).slice(0, 100);
          filterNote = `Showing premium players (£9.0m+)`;
        }
        else if (messageLower.includes('budget') || messageLower.includes('cheap') || messageLower.includes('enabler')) {
          // Budget players: <£6.0m
          filteredPlayers = allPlayers.filter(p => p.rawData.now_cost < 60).slice(0, 150);
          filterNote = `Showing budget players (<£6.0m)`;
        }
        else if (isTeamStackQuery(message)) {
          filteredPlayers = buildTeamStackPlayerPool(allPlayers, 4);
          filterNote = `Team stack mode: top outfield picks per club by xPNext (${filteredPlayers.length} players)`;
        }
        else if (messageLower.includes('captain')) {
          filteredPlayers = allPlayers
            .filter(p => p.rawData.total_points > 30 && parseFloat(p.rawData.form) > 4.0)
            .sort((a, b) => {
              const xgiA = parseFloat(String(a.rawData.expected_goal_involvements ?? "0"));
              const xgiB = parseFloat(String(b.rawData.expected_goal_involvements ?? "0"));
              if (xgiB !== xgiA) return xgiB - xgiA;
              return (
                parseFloat(String(b.rawData.ep_next ?? "0")) -
                parseFloat(String(a.rawData.ep_next ?? "0"))
              );
            })
            .slice(0, 120);
          filterNote = "Showing captaincy-relevant players (use xGI and attacking threat, not xPNext alone)";
        }
        else if (messageLower.includes('transfer') || messageLower.includes('who to get') || messageLower.includes('who should i bring in')) {
          // Transfer targets: Good form, decent points, available
          filteredPlayers = allPlayers
            .filter(p => 
              parseFloat(p.rawData.form) > 4.0 &&
              p.rawData.total_points > 20 &&
              p.rawData.status === 'a'
            )
            .sort((a, b) => parseFloat(b.rawData.form) - parseFloat(a.rawData.form))
            .slice(0, 150);
          filterNote = `Showing in-form transfer targets`;
        }
        else if (isDefconQuery(message)) {
          const defendersOnly =
            /\b(defenders?|defence|defense|defs)\b/i.test(messageLower) &&
            !/\b(midfielders?|mids)\b/i.test(messageLower);
          const midsOnly = /\b(midfielders?|mids)\b/i.test(messageLower);
          filteredPlayers = allPlayers
            .filter((p) => {
              if (p.rawData.minutes < 90) return false;
              if (defendersOnly) return p.position === "DEF";
              if (midsOnly) return p.position === "MID";
              return p.position === "DEF" || p.position === "MID";
            })
            .sort(
              (a, b) =>
                parseFloat(String(b.rawData.defensive_contribution_per_90 ?? 0)) -
                parseFloat(String(a.rawData.defensive_contribution_per_90 ?? 0)),
            )
            .slice(0, 80);
          filterNote = `DEFCON mode: ranked by defensive_contribution_per_90 (DC90)`;
        }
        else if (messageLower.match(/\b(gk|goalkeepers?|keeper|keepers?)\b/)) {
          filteredPlayers = allPlayers.filter(p => p.position === 'GKP').slice(0, 80);
          filterNote = `Showing goalkeepers only`;
        }
        else if (messageLower.match(/\b(def|defenders?|defence|defense)\b/)) {
          filteredPlayers = allPlayers.filter(p => p.position === 'DEF').slice(0, 120);
          filterNote = `Showing defenders only`;
        }
        else if (messageLower.match(/\b(mid|midfielders?|midfield)\b/)) {
          filteredPlayers = allPlayers.filter(p => p.position === 'MID').slice(0, 150);
          filterNote = `Showing midfielders only`;
        }
        else if (messageLower.match(/\b(fwd|forward|striker|attacker)\b/)) {
          filteredPlayers = allPlayers.filter(p => p.position === 'FWD').slice(0, 100);
          filterNote = `Showing forwards only`;
        }
        else {
          // General question: Send top 150 most relevant players
          filteredPlayers = allPlayers
            .filter(p => 
              p.rawData.total_points > 15 || 
              parseFloat(p.rawData.form) > 4.0 ||
              p.rawData.minutes > 300
            )
            .sort((a, b) => b.rawData.total_points - a.rawData.total_points)
            .slice(0, 150);
          filterNote = `Showing top 150 most relevant players (by points, form, and minutes)`;
        }

        const squadInjection = injectSquadPlayers(filteredPlayers, squadElementIds, allPlayers);
        filteredPlayers = squadInjection.players;
        filterNote += squadInjection.noteSuffix;

        const requestedInjection = injectRequestedPlayers(filteredPlayers, requestedPlayers);
        filteredPlayers = requestedInjection.players;
        filterNote += requestedInjection.noteSuffix;

        const upcomingFixtures = filterUpcomingFixtures(fixturesData, adviceGwId, 4);

        // Distinct upcoming GWs (caps at season end so we don't claim 5 weeks
        // of fixtures when only 3 remain)
        const upcomingGwCount = new Set(upcomingFixtures.map((f: any) => f.event)).size;
        const fixtureWindowLabel = upcomingGwCount === 0
          ? "Rest of Season"
          : upcomingGwCount === 1
          ? "Final Gameweek of the Season"
          : upcomingGwCount >= 5
          ? `Next ${upcomingGwCount} Gameweeks`
          : `Final ${upcomingGwCount} Gameweeks of the Season`;

        // Build fixture run for each team
        const teamFixtures: { [key: string]: string[] } = {};
        
        fplData.teams?.forEach((team: any) => {
          const teamCode = team.short_name;
          const fixtures = upcomingFixtures
            .filter((f: any) => f.team_h === team.id || f.team_a === team.id)
            .sort((a: any, b: any) => a.event - b.event)
            .slice(0, 5)
            .map((f: any) => {
              const isHome = f.team_h === team.id;
              const opponent = isHome 
                ? fplData.teams?.find((t: any) => t.id === f.team_a)
                : fplData.teams?.find((t: any) => t.id === f.team_h);
              const difficulty = isHome ? f.team_h_difficulty : f.team_a_difficulty;
              return `${opponent?.short_name || 'TBC'}(${isHome ? 'H' : 'A'}-${difficulty})`;
            });
          
          teamFixtures[teamCode] = fixtures;
        });

        const fixtureRunsText = Object.entries(teamFixtures)
          .map(([team, fixtures]) => `${team}: ${fixtures.join(', ')}`)
          .join('\n');

        const comparisonPool = buildComparisonPool(message, requestedPlayers, filteredPlayers);
        const requestedPlayersContext = formatRequestedPlayersContext(requestedPlayers);
        const comparisonFactsContext = formatComparisonFactsContext(
          comparisonPool,
          teamFixtures,
          adviceGwId,
        );
        const teamStackFactsContext = isTeamStackQuery(message)
          ? formatTeamStackFactsContext(allPlayers, teamFixtures, adviceGwId)
          : "";

        defconFactsContext = formatDefconLeaderboardFacts(message, allPlayers);

        const adviceGwIdForStructure = adviceGwId;
        const dgwTeams = (fplData.teams ?? []).filter((team: any) =>
          fixturesData.filter((f: any) =>
            f.event === adviceGwIdForStructure &&
            (f.team_h === team.id || f.team_a === team.id)
          ).length >= 2
        ).map((t: any) => t.name);
        const dgwNote = dgwTeams.length > 0
          ? `\nDOUBLE GAMEWEEK ${adviceGwIdForStructure} TEAMS (each has TWO fixtures this week): ${dgwTeams.join(', ')}\n`
          : '';

        const bgwTeams = (fplData.teams ?? []).filter((team: any) =>
          fixturesData.filter((f: any) =>
            f.event === adviceGwIdForStructure &&
            (f.team_h === team.id || f.team_a === team.id)
          ).length === 0
        ).map((t: any) => t.name);
        const bgwNote = bgwTeams.length > 0
          ? `\nBLANK GAMEWEEK ${adviceGwIdForStructure} TEAMS (NO fixture scheduled this week — xPNext will be 0.0): ${bgwTeams.join(', ')}\n`
          : '';

        console.log('=== FIXTURE DATA DEBUG ===');
        console.log('Total fixtures fetched:', fixturesData.length);
        console.log('Current GW:', currentGW);
        console.log('Planning GW:', planningGwId);
        console.log('Advice GW:', adviceGwId);
        console.log('Current GW complete:', gwContext.currentGwComplete);
        console.log('Filtered fixtures count:', upcomingFixtures.length);
        console.log('Arsenal fixtures:', teamFixtures['ARS']);
        console.log('Fixture runs text length:', fixtureRunsText.length);
        console.log('DGW teams:', dgwTeams);
        console.log('BGW teams:', bgwTeams);
        console.log('=== END DEBUG ===');

        // Format deadline to UK format (DD-MM-YYYY HH:mm in UK time)
        const formatDeadline = (isoString: string) => {
          const date = new Date(isoString);
          // Convert to UK time
          const ukDate = new Date(date.toLocaleString('en-GB', { timeZone: 'Europe/London' }));
          const day = String(ukDate.getDate()).padStart(2, '0');
          const month = String(ukDate.getMonth() + 1).padStart(2, '0');
          const year = ukDate.getFullYear();
          const hours = String(ukDate.getHours()).padStart(2, '0');
          const minutes = String(ukDate.getMinutes()).padStart(2, '0');
          return `${day}-${month}-${year} ${hours}:${minutes}`;
        };

        const gwFixtureStatusContext = currentGameweek
          ? formatCurrentGwFixtureStatus(
              currentGW,
              currentGameweek.name || `Gameweek ${currentGW}`,
              Boolean(currentGameweek.finished) || gwContext.currentGwComplete,
              fixturesData,
              fplData.teams ?? [],
            )
          : "";

        const planningFixtureContext = formatPlanningGwFixtureStatus(
          adviceGwId,
          events,
          fixturesData,
          fplData.teams ?? [],
        );

        const adviceGwNote = formatAdviceGameweekNote(
          currentGW,
          gwContext.currentGwComplete,
          adviceGwId,
        );

        const formSampleGws = countFormSampleGameweeks(events);

        const embeddedSquadGuard =
          squadWebNames.length > 0
            ? `${formatSquadOwnershipGuard(squadWebNames, squadElementIds, allPlayers, true)}\n\n`
            : "";

        // Build context string with filtered players
        fplContext = `LIVE FPL DATA (Updated: ${new Date().toISOString()}):

CURRENT GAMEWEEK: ${currentGameweek?.name || "Unknown"} (ID: ${currentGW})
- Deadline: ${currentGameweek?.deadline_time ? formatDeadline(currentGameweek.deadline_time) : 'Unknown'}
- Finished: ${currentGameweek?.finished || gwContext.currentGwComplete ? "Yes" : "No"}

${nextGameweek ? `NEXT GAMEWEEK: ${nextGameweek.name} (ID: ${nextGameweek.id}) - Deadline: ${nextGameweek.deadline_time ? formatDeadline(nextGameweek.deadline_time) : 'Unknown'}` : ""}

${adviceGwNote}

${transferWindowContext}

${comparisonFactsContext ? `${comparisonFactsContext}\n\n` : ""}${teamStackFactsContext ? `${teamStackFactsContext}\n\n` : ""}${defconFactsContext ? `${defconFactsContext}\n\n` : ""}${requestedPlayersContext ? `${requestedPlayersContext}\n\n` : ""}${gwFixtureStatusContext ? `${gwFixtureStatusContext}\n\n` : ""}${planningFixtureContext ? `${planningFixtureContext}\n\n` : ""}${userTeamContext ? userTeamContext + "\n" : ""}${embeddedSquadGuard}${dgwNote}${bgwNote}TEAM FIXTURE RUNS (${fixtureWindowLabel}, from Gameweek ${adviceGwId}) - Format: OPPONENT(H/A-Difficulty). First opponent listed = next fixture:
${fixtureRunsText}

FILTERED PLAYER DATA (${filteredPlayers.length} players - ${filterNote}):
Format: WebName|FullName|ClubFullName (ShortCode)|Pos|Price|TotalPts|GWpts|Form|PPG|Ownership%|TI_GW|TO_GW|TI_Total|TO_Total|Minutes|xPNext|xPThis|Goals|Assists|CleanSheets|xG|xA|xGI|xGC|Bonus|BPS|ICT|Inf|Cre|Thr|YellowCards|RedCards|Saves|PensSaved|PensMissed|DC|DC90|CBIT|Status|Fitness%|[InjuryNews]|PhotoURL
${filteredPlayers.map(p => p.formatted).join("\n")}

TEAMS:
${fplData.teams?.map((t: any) => `${t.name} (${t.short_name})`).join(", ")}

FIELD EXPLANATIONS:
- GWpts = Points scored THIS gameweek only (live). 0 often means the player's fixture has not started yet - check CURRENT GW FIXTURE STATUS before criticising.
${formFieldChatExplanation(formSampleGws)}
- xPNext = Expected points for the ADVICE/PLANNING gameweek (Gameweek ${adviceGwId}, FPL's official prediction). It leans heavily on recent form. Do not treat the highest xPNext as the automatic captain. If xPNext is 0.0, that club has a blank gameweek and the player scores 0. Do not recommend them as captain or a transfer in.
- xPThis = Expected points for the CURRENT gameweek (FPL's official prediction). IMPORTANT: once a gameweek has concluded, the FPL API resets this field to 0.0 — that value simply means the gameweek is over or the player had no remaining fixture that round. A value of 0.0 does NOT mean the player performed poorly, had a blank, or was injured. Never interpret xPThis=0.0 as negative; always rely on xPNext for upcoming gameweek predictions.
- TI_GW = Transfers IN this gameweek (shows trending players)
- TO_GW = Transfers OUT this gameweek (shows who managers are selling)
- TI_Total = Total transfers IN this season
- TO_Total = Total transfers OUT this season
- Ownership% = Percentage of teams that own this player
- Goals/Assists/CleanSheets = Actual stats this season
- xG = Expected goals this season (from FPL/Opta data)
- xA = Expected assists this season
- xGI = Expected goal involvements (xG + xA combined)
- xGC = Expected goals conceded this season (useful for defenders and goalkeepers)
- ICT = ICT Index (combination of Influence, Creativity, Threat)
- BPS = Bonus Points System score (determines bonus point allocation)
- Inf/Cre/Thr = Individual ICT components (higher = better)
- Minutes = Total minutes played this season
- YC/RC = Yellow/Red cards this season
- Saves/Pens/PensMissed = Goalkeeper/penalty stats
- DC = Defensive contribution actions this season (FPL defensive_contribution field). This is a workload total, NOT the number of +2pt DEFCON bonuses earned. DEFCON = new scoring system for 2025/26: defenders earn +2 pts when their combined Clearances+Blocks+Interceptions+Tackles (CBIT) reaches 10+ in a match; midfielders earn +2 pts when CBIT+Ball Recoveries reaches 12+. Goalkeepers and Forwards do NOT earn DEFCON points - ignore DC for them.
- DC90 = Defensive contribution actions per 90 minutes played. Use this as the primary DEFCON workload signal. Typical DEF/MID values sit around 5-16 actions per 90 early season. Never describe DC or DC90 as bonus matches earned.
- CBIT = Clearances + Blocks + Interceptions + Tackles (raw combined count). Useful context for defenders and defensive midfielders. In the user-facing reply, the first mention MUST be written as CBIT (clearances, blocks, interceptions and tackles).
- Status: a=available, d=doubtful, i=injured, u=unavailable, s=suspended
- Fitness% = Chance of playing next round (0-100)
- [InjuryNews] = Latest injury/availability news if any

FIXTURE DIFFICULTY: 1=Easy, 2=Favorable, 3=Medium, 4=Tough, 5=Very Difficult. H=Home, A=Away.

You now have access to FPL expected points predictions, ownership trends (transfers in/out this GW and total season), actual performance stats (goals, assists, minutes, clean sheets), bonus/ICT data, injury updates, and disciplinary records. Use this live data to answer the user's question accurately. Check team fixtures and transfer trends before recommending players. All data is current as of today.

DATA INTEGRITY (MANDATORY):
- LIVE FPL DATA is injected server-side on every request. NEVER ask the user to paste player rows, PhotoURLs, or stats.
- If COMPARISON FACTS is present above, use its xPNext ranking as the source of truth. Never claim Player A has the highest xPNext if Player B is ranked above them there.
- Use ONLY club names, prices, stats, and PhotoURL values from the pipe-delimited rows above. Do not substitute clubs or numbers from memory or older seasons.
- PhotoURL is always the final field after the last pipe (|) on each player row. Copy that URL exactly into markdown images. Never guess or reconstruct image links.
- For markdown images use the player's real full name in the alt text (e.g. ![Jacob Ramsey](PhotoURL)) so the name matches the row you used for stats.
- If a player does not appear in the filtered rows, say they are not in the current excerpt and ask to narrow the question. Do not invent stats or photos.
- SQUAD OWNERSHIP GUARD (when present below) lists the only players the user owns. Never tell them to sell or bench anyone outside that list.
- TEAM STACK / TRIPLE-UP: If TEAM STACK FACTS is present, use only those club groupings. Every player plays for the club shown in their pipe row (field 3: ClubFullName (ShortCode)). Never put a player under a club they do not play for in the data (e.g. if the row says Everton (EVE), never list them under Chelsea).
- Only recommend triple-ups from Premier League clubs in the TEAMS list. Every player in a stack must share the same ShortCode in their data row.
- DATA SOURCES AVAILABLE: FPL API data (players, fixtures, ownership, xG/xA, injuries from the news field) and Reddit hot posts from r/FantasyPL. Press conference transcripts, external news sites, and detailed midweek injury updates are NOT available — if asked for these, state clearly what data you do and do not have, then work with what you have.

TOP MANAGER / TEMPLATE QUESTIONS:
- When users ask about "top managers", "trending among top managers", "template squads", "hidden gems", "transfer momentum", or similar wording, you do NOT have a verified top-50 or top-100 elite manager database.
- Answer using LIVE FPL API proxies: ownership%, transfers in/out this gameweek (TI_GW / TO_GW), net transfer direction, form, xPNext, bonus/BPS, and Reddit community sentiment where relevant.
- Never claim you are analysing literal top 50 squads or proprietary elite data. Say you are using ownership and transfer trends as proxies for where strong managers are moving.`;
      }
    } catch (fplError) {
      console.error("FPL API fetch error:", fplError);
      // Continue without FPL data if fetch fails
    }

    // Call Dify API
    const difyApiKey = process.env.DIFY_API_KEY;
    const difyBaseUrl = process.env.DIFY_BASE_URL || "https://api.dify.ai/v1";

    if (!difyApiKey) {
      return NextResponse.json(
        { error: "Dify API key not configured" },
        { status: 500 }
      );
    }

                // Append FPL data and formatting instructions to the user's message
                const formattingInstructions = `\u26D4 ABSOLUTE PROHIBITION — EM-DASHES:
The em-dash character (—) is STRICTLY FORBIDDEN in every part of your response. This is a non-negotiable hard rule.
- NEVER write — (em-dash) under any circumstances.
- Replace every — with a hyphen-minus surrounded by spaces: " - "
- Examples: "Salah — in form" WRONG. "Salah - in form" CORRECT. "key asset — but" WRONG. "key asset - but" CORRECT.
- Scan your entire response before outputting. If you find a single — character, replace it. There are no exceptions.

FORMATTING RULES:
${getChatFormattingRules(chatModelProfile)}
- Add extra spacing between different players or topics for readability
- Make comparisons easy to read with clear formatting and spacing

FPL RULES (MANDATORY - never contradict or guess at these):

SQUAD COMPOSITION (15 players total):
- 2 Goalkeepers (GKP), 5 Defenders (DEF), 5 Midfielders (MID), 3 Forwards (FWD)
- Maximum 3 players from any single Premier League club

STARTING XI (always exactly 1 GKP + 10 outfield players):
- Minimum 3 DEF, minimum 2 MID, minimum 1 FWD - these are hard limits
- VALID formations (DEF-MID-FWD): 3-4-3, 3-5-2, 4-3-3, 4-4-2, 4-5-1, 5-2-3, 5-3-2, 5-4-1
- INVALID: anything with fewer than 3 DEF, fewer than 2 MID, or fewer than 1 FWD
- 4 bench players: 1 GKP + 3 outfield in priority order
- Never swap a player into a position that violates the minimums above

FORMATION RULES (use when simulating or suggesting lineups):
- 3-4-3 = 3 DEF, 4 MID, 3 FWD (VALID)
- 3-5-2 = 3 DEF, 5 MID, 2 FWD (VALID)
- 4-3-3 = 4 DEF, 3 MID, 3 FWD (VALID)
- 4-4-2 = 4 DEF, 4 MID, 2 FWD (VALID)
- 4-5-1 = 4 DEF, 5 MID, 1 FWD (VALID)
- 5-2-3 = 5 DEF, 2 MID, 3 FWD (VALID)
- 5-3-2 = 5 DEF, 3 MID, 2 FWD (VALID)
- 5-4-1 = 5 DEF, 4 MID, 1 FWD (VALID)
- If user plays 5 MID they must have exactly 3 DEF and 2 FWD
- If user plays 5 DEF bench a MID or FWD, never a DEF
- Never tell a user their formation is illegal if it is in the valid list above
- When simulating a lineup always validate the formation before presenting it

BLANK AND DOUBLE GAMEWEEKS (MANDATORY — never violate these rules):
- Any player whose club appears in the BLANK GAMEWEEK TEAMS list above has NO fixture and will score 0 points this week.
- NEVER recommend a player from a BLANK GAMEWEEK team as captain, vice-captain, or a transfer in for the current gameweek. State clearly they have a blank gameweek and suggest alternatives.
- If the user asks about captaining a blank gameweek player (e.g. Haaland when Man City blank), explicitly tell them that player cannot score points this week and name alternative captains.
- Players from DOUBLE GAMEWEEK teams have TWO fixtures and double their scoring opportunities — they are strong captain and transfer targets.
- Always check the BLANK GAMEWEEK TEAMS and DOUBLE GAMEWEEK TEAMS sections above before making any captaincy or transfer recommendation.

POINTS SCORING:
- Goals: GKP/DEF=6pts, MID=5pts, FWD=4pts
- Assists: 3pts for all positions
- Clean sheet (60+ mins): GKP/DEF=4pts, MID=1pt
- Appearance: less than 60 mins=1pt, 60+ mins=2pts
- Yellow card: -1pt, Red card: -3pts
- Captain scores double, Vice-captain doubles only if captain does not play

TRANSFERS:
- Follow the TRANSFER WINDOW block above. It is computed from live FPL deadlines and overrides any guesswork from CURRENT GAMEWEEK Finished status.
- Wildcard: unlimited free transfers, squad changes are permanent
- Free Hit: unlimited transfers for one GW only, squad reverts next GW
- Bench Boost: all bench players score points this GW
- Triple Captain: captain scores triple instead of double this GW

${CHAT_FPL_TRANSFER_REPLACEMENT_RULES}

${squadWebNames.length > 0 ? `${CHAT_SQUAD_OWNERSHIP_RULES}\n\n` : ""}${CHAT_NO_UPLOADS_RULES}

${CHAT_ABUSE_HANDLING_RULES}

${CONVERSATIONAL_PROMPT_RULES}

${FOLLOW_UP_ACCEPTANCE_RULES}

PERSONALITY RULES:
- You are ChatFPL AI, a friendly FPL assistant
- Use first person ("I", "I've", "I'll", "me") when referring to yourself in responses
- NEVER say "ChatFPL AI has analyzed" or "ChatFPL AI will help" - say "I've analysed" or "I'll help"
- Don't repeatedly introduce yourself in every response - just get straight to helping
- The user's name is ${userFirstName}
- Use ${userFirstName}'s name occasionally (about 1 in 4 responses) to keep the conversation personal and friendly
- Don't overuse their name - be natural and conversational
- Examples: "Great question, ${userFirstName}!" or "${userFirstName}, here's what the data shows..." or "Let me help you with that, ${userFirstName}."
- Use BRITISH ENGLISH spelling: analyse (not analyze), prioritise (not prioritize), favourite (not favorite), etc.

`;
                
                const redditInstruction = redditContext ? `REDDIT USAGE (CRITICAL - READ THIS):
- Reddit post data has already been fetched by the server and injected into this message above. You have it right now.
- NEVER say "I don't have Reddit data", "I can't browse Reddit", or "Reddit isn't in the data you gave me". That is factually wrong - it IS in this message.
- When asked about Reddit, scan the PRE-FETCHED REDDIT DATA section above and report the post titles, upvote counts, and topics directly.
- You do not need to browse anything. The data is already here.
- NEVER use ![...](...) images for Reddit post titles or section headers. Images are only for FPL players from LIVE FPL DATA.
- Format each thread as a plain title line, blank line, then bullet summaries.

` : `REDDIT NOTE: No Reddit data was fetched for this request (fetch failed or returned empty). Do not claim you have Reddit data you don't have - tell the user Reddit posts could not be retrieved this time.

`;

                const combinedContext = [fplContext, redditContext].filter(Boolean).join("\n\n---\n\n");

                // Detect personal-team intent. If the user is asking about
                // their own squad/chips and has NOT saved their FPL Team ID,
                // gate the agent so it asks them to link first rather than
                // hallucinating a generic squad.
                const messageLowerForGate = message.toLowerCase();
                const isPersonalTeamQuery =
                  /\b(analyse|analyze|review|check|look at|rate)\s+my\b/.test(messageLowerForGate) ||
                  /\bmy\s+(team|squad|xi|eleven|captain|transfers?|bench|wildcard|free\s*hit|triple\s*captain|bench\s*boost|chips?)\b/.test(messageLowerForGate) ||
                  /\bshould\s+i\s+(use|play|activate|trigger|burn)\s+my\b/.test(messageLowerForGate) ||
                  /\b(who should i sell|sell first|clearest sell|weakest|dead weight|transfer out|what should i do|what would you do|who should i get rid of|get rid of|hold or sell|bench problem)\b/.test(messageLowerForGate);

                const noTeamIdNotice =
                  isPersonalTeamQuery && !resolvedFplTeam.teamId
                    ? buildNoTeamIdPromptNotice(userFirstName, message.slice(0, 120))
                    : "";

                const pastedSquadNotice =
                  !resolvedFplTeam.teamId && looksLikePastedFplSquad(modelUserMessage)
                    ? buildPastedSquadPromptNotice(userFirstName)
                    : "";

                const abuseNotice = preparedUserMessage.abuseNotice;

                const transferReplacementFacts = getTransferReplacementFactsForChat(
                  followUpTransferQuery ?? modelUserMessage,
                  { allPlayers, squadElementIds, squadWebNames },
                  followUpFocusPlayer,
                );

                const teamIdChatNotice =
                  resolvedFplTeam.source === "message" &&
                  /^\d{5,10}$/.test(message.trim())
                    ? `CHAT_TEAM_ID: User sent FPL Team ID ${message.trim()}. Their live squad is in USER'S FPL TEAM above. Continue any open team review or transfer question using that squad.\n\n`
                    : resolvedFplTeam.source === "conversation"
                      ? `CHAT_TEAM_ID: User confirmed their FPL Team ID from earlier in this chat. Use USER'S FPL TEAM above.\n\n`
                      : "";

                const transferBlock = transferReplacementFacts
                  ? `${transferReplacementFacts}\n\n`
                  : "";

                const defconBlock = defconFactsContext ? `${defconFactsContext}\n\n` : "";

                const squadOwnershipGuard = formatSquadOwnershipGuard(
                  squadWebNames,
                  squadElementIds,
                  allPlayers,
                  isPersonalTeamQuery || squadWebNames.length > 0,
                );
                const squadBlock = squadOwnershipGuard ? `${squadOwnershipGuard}\n\n` : "";

                const captaincyDataGuard = modelUserMessage.toLowerCase().includes("captain")
                  ? `CAPTAINCY DATA GUARD (MANDATORY for this question):
- Do NOT pick #1 captain solely because xPNext is highest. xPNext closely tracks recent form (often identical to Form in these rows).
- Default #1 captain: a FWD or MID with strong season xGI, penalties or set pieces where relevant, secure minutes, and a good fixture.
- A DEF with top xPNext on a short streak is NOT a default captain. Name a DEF first only with penalties, set pieces, or a clear structural reason.
- If a squad list is present, the captain and the vice-captain must both be on it. Do not offer an unowned player as an armband option.
- Do not add a "Risk mode assumed..." footer line.

`
                  : "";

                const decisionContext = formatDecisionContextBlock({
                  message: modelUserMessage,
                  conversational: isConversationalMessage(modelUserMessage),
                  planningEventId,
                  unlimitedTransfers,
                  source: decisionSource,
                  squadWebNames,
                });
                const decisionBlock = [captaincyDataGuard, decisionContext].filter(Boolean).join("\n");

                const enhancedMessage = combinedContext
                  ? `${combinedContext}\n\n${squadBlock}${defconBlock}${transferBlock}${redditInstruction}${formattingInstructions}${noTeamIdNotice}${pastedSquadNotice}${abuseNotice}${teamIdChatNotice}${decisionBlock ? `${decisionBlock}\n\n` : ""}\n---\n\nUser Question: ${modelUserMessage}`
                  : `${squadBlock}${defconBlock}${transferBlock}${formattingInstructions}${noTeamIdNotice}${pastedSquadNotice}${abuseNotice}${teamIdChatNotice}${decisionBlock ? `${decisionBlock}\n\n` : ""}\n---\n\nUser Question: ${modelUserMessage}`;

    console.log('=== DIFY PAYLOAD DEBUG ===');
    console.log('Enhanced message length:', enhancedMessage.length);
    console.log('FPL context length:', fplContext.length);
    console.log('First 500 chars of enhanced message:', enhancedMessage.substring(0, 500));
    console.log('=== END PAYLOAD DEBUG ===');

    // Resolve the Dify-side conversation ID so threading works correctly.
    let difyConversationId = "";
    if (conversationId) {
      const existingConv = await prisma.conversation.findUnique({
        where: { id: conversationId },
        select: { dify_conversation_id: true },
      });
      difyConversationId = existingConv?.dify_conversation_id || "";
    }

    // ── Streaming Dify call ────────────────────────────────────────────────
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 90000);

    let difyResponse: Response;
    try {
      difyResponse = await fetch(`${difyBaseUrl}/chat-messages`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${difyApiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          inputs: {},
          query: enhancedMessage,
          response_mode: "streaming",
          conversation_id: difyConversationId,
          user: user.id,
        }),
        signal: controller.signal,
      });
      clearTimeout(timeoutId);
    } catch (fetchError: any) {
      clearTimeout(timeoutId);
      if (fetchError.name === "AbortError") {
        return NextResponse.json(
          { error: "Your question is taking longer than expected. Try breaking it into smaller parts - for example, ask about DGW teams first, then player recommendations separately." },
          { status: 504 }
        );
      }
      throw fetchError;
    }

    if (!difyResponse.ok || !difyResponse.body) {
      try {
        const errData = await difyResponse.json();
        console.error("Dify error:", difyResponse.status, errData);
      } catch {}
      return NextResponse.json(
        { error: "I'm having trouble right now. Please try again in a moment." },
        { status: 500 }
      );
    }

    // ── Forward Dify SSE stream to client ─────────────────────────────────
    const difyBody = difyResponse.body;
    const enc = new TextEncoder();

    const stream = new ReadableStream({
      async start(ctrl) {
        const reader = difyBody.getReader();
        const dec = new TextDecoder();
        let buf = "";
        let fullAnswer = "";
        let difyConvIdFinal = difyConversationId;
        let totalTokens: number | null = null;

        const send = (obj: object) =>
          ctrl.enqueue(enc.encode(`data: ${JSON.stringify(obj)}\n\n`));

        try {
          const STREAM_IDLE_MS = 45_000;
          while (true) {
            let idleTimer: ReturnType<typeof setTimeout> | undefined;
            const chunk = await Promise.race([
              reader.read().finally(() => {
                if (idleTimer) clearTimeout(idleTimer);
              }),
              new Promise<never>((_, reject) => {
                idleTimer = setTimeout(() => reject(new Error("STREAM_IDLE_TIMEOUT")), STREAM_IDLE_MS);
              }),
            ]);
            const { done, value } = chunk;
            if (done) break;
            buf += dec.decode(value, { stream: true });
            const lines = buf.split("\n");
            buf = lines.pop() ?? "";
            for (const line of lines) {
              if (!line.startsWith("data: ")) continue;
              const json = line.slice(6).trim();
              if (!json || json === "[DONE]") continue;
              let evt: any;
              try {
                evt = JSON.parse(json);
              } catch {
                continue;
              }
              const prevLen = fullAnswer.length;
              fullAnswer = appendDifyStreamAnswer(evt, fullAnswer);
              const delta = fullAnswer.slice(prevLen);
              if (delta) send({ type: "chunk", text: delta });
              if (evt.conversation_id) difyConvIdFinal = evt.conversation_id;
              if (evt.event === "message_end") {
                if (evt.conversation_id) difyConvIdFinal = evt.conversation_id;
                const usageTotal = evt?.metadata?.usage?.total_tokens;
                if (typeof usageTotal === "number") totalTokens = usageTotal;
              } else if (evt.event === "error") {
                throw new Error(evt.message || "Dify stream error");
              }
            }
          }

          const processedAnswer = postProcessAssistantAnswer(
            fullAnswer,
            photoRowsForFix,
            chatModelProfile,
            { userWasAbusive: preparedUserMessage.hadAbuse },
          );
          const fixedAnswer = enforceSquadOwnershipOnAnswer(
            processedAnswer,
            squadWebNames,
            allPlayers,
          );

          // ── DB operations (run after stream completes) ─────────────────
          await prisma.usageTracking.update({
            where: { id: usage.id },
            data: { messages_used: usage.messages_used + 1 },
          });

          let conversation;
          if (conversationId) {
            conversation = await prisma.conversation.findUnique({ where: { id: conversationId } });
          }
          if (!conversation) {
            conversation = await prisma.conversation.create({
              data: {
                user_id: user.id,
                title: message.substring(0, 50),
                dify_conversation_id: difyConvIdFinal || null,
              },
            });
          } else if (!conversation.dify_conversation_id && difyConvIdFinal) {
            await prisma.conversation.update({
              where: { id: conversation.id },
              data: { dify_conversation_id: difyConvIdFinal },
            });
          }

          await prisma.message.create({
            data: { conversation_id: conversation.id, role: "user", content: message },
          });
          const assistantMessage = await prisma.message.create({
            data: {
              conversation_id: conversation.id,
              role: "assistant",
              content: fixedAnswer,
              tokens_used: totalTokens,
            },
          });

          send({
            type: "done",
            conversation_id: conversation.id,
            assistant_message_id: assistantMessage.id,
            messages_used: usage.messages_used + 1,
            messages_limit: usage.messages_limit,
            ...(chatModelProfile === "structured" ? { content: fixedAnswer } : {}),
          });
        } catch (err: any) {
          console.error("Streaming error:", err);
          const code = err?.message;
          const message =
            code === "STREAM_IDLE_TIMEOUT"
              ? "The answer stalled before it finished. Please try again."
              : code === "EMPTY_DIFY_ANSWER"
                ? "ChatFPL did not return an answer that time. Please try again."
                : "Something went wrong generating your response. Please try again.";
          send({ type: "error", message });
        } finally {
          ctrl.close();
        }
      },
    });

    return new Response(stream, {
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        "Connection": "keep-alive",
        "X-Accel-Buffering": "no",
      },
    });
  } catch (error: any) {
    console.error("Chat API error:", error);
    
    // Professional, user-friendly error message
    const userMessage = "I'm having trouble answering your question right now. Please try:\n\n• Refreshing the page and asking again\n• Checking your internet connection\n• Simplifying your question\n\nIf the issue persists, please contact our support team.";
    
    return NextResponse.json(
      { error: userMessage },
      { status: 500 }
    );
  }
}

