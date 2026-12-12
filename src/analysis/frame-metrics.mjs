const range = (a, b) => Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y));
const percent = (part, total) => total ? Math.round(1000 * part / total) / 10 : null;
const round = value => Math.round(100 * value) / 100;
const canAttack = unit => unit.body?.some(([part, hits]) =>
    hits > 0 && (part === "attack" || part === "ranged_attack"));
const canHeal = unit => unit.body?.some(([part, hits]) => part === "heal" && hits > 0);

export function scoreFrames(frames, mode, firstAttack) {
    const isControl = mode === "season4-pain-and-gain-basic";
    let flagTicks = 0;
    let ownLeadTicks = 0;
    let ownRateSum = 0;
    let enemyRateSum = 0;
    let contactTicks = 0;
    let outnumbered = 0;
    let supported = 0;
    let comparablePairs = 0;
    let ownLostHits = 0;
    let enemyLostHits = 0;
    let ownDisappeared = 0;
    let enemyDisappeared = 0;
    let movesAccepted = 0;
    let movesComparable = 0;
    let movesArrived = 0;
    let peakDeficit;
    let peakHitLoss;
    let worstRateSwing;
    let largestRecoveryLoss;
    let previous;
    const byTick = new Set(frames.map(frame => frame.tick));
    const purposeCounts = new Map();
    const engagementStances = new Map();
    let multipleMedicAssignments = 0;
    let assessedEngagementTicks = 0;
    const maneuvers = {};
    const probing = { comparable: 0, moveArrived: 0, targetApproached: 0, followedByConcentration: 0 };
    let pendingProbes = [];
    let battlefield;
    const siteHistory = [];
    const openingPostures = [];
    const recovery = { comparable: 0, fatigued: 0, moveAccepted: 0, moveArrived: 0, disappeared: 0 };

    for (const frame of frames) {
        movesAccepted += frame.moves.filter(move => move.code === 0).length;
        for (const { purpose } of frame.goals) {
            if (purpose) purposeCounts.set(purpose, (purposeCounts.get(purpose) ?? 0) + 1);
        }
        const active = frame.creeps.filter(unit => canAttack(unit) || canHeal(unit));
        const maneuver = frame.planning?.maneuver;
        const site = frame.planning?.battlefield;
        const posture = frame.planning?.openingPosture;
        if (posture?.tick === frame.tick) openingPostures.push(posture);
        if (site) {
            if (!battlefield || site.x !== battlefield.x || site.y !== battlefield.y) {
                if (battlefield) battlefield.endReason = "replanned";
                battlefield = { ...site, observedTicks: 0, lastTick: frame.tick, peakStationed: 0 };
                siteHistory.push(battlefield);
            }
            battlefield.observedTicks++;
            battlefield.lastTick = frame.tick;
            battlefield.peakStationed = Math.max(battlefield.peakStationed, site.stationed);
            if (Number.isFinite(site.medicsStationed)) battlefield.peakMedicsStationed =
                Math.max(battlefield.peakMedicsStationed ?? 0, site.medicsStationed);
        }
        if (battlefield && typeof frame.planning?.battlefieldEnd === "string") battlefield.endReason = frame.planning.battlefieldEnd;
        if (battlefield && firstAttack?.tick === frame.tick) {
            const firing = new Set(firstAttack.attacks.map(action => action.id));
            const distances = frame.creeps.filter(unit => unit.my === true && firing.has(unit.id))
                .map(unit => range(unit, battlefield));
            if (distances.length) battlefield.firstAttackDistance = Math.min(...distances);
        }
        if (maneuver?.applied) {
            const series = maneuvers[maneuver.kind] ??= { ticks: 0, members: 0 };
            series.ticks++;
            series.members += maneuver.members;
        }
        const own = active.filter(unit => unit.my === true);
        const enemies = active.filter(unit => unit.my === false);
        const directives = new Map((frame.tacticalFeedback ?? []).filter(item => item.engagement)
            .map(item => [item.id, item.engagement]));
        if (directives.size) assessedEngagementTicks++;
        const assignedMedics = new Set();
        for (const directive of directives.values()) {
            engagementStances.set(directive.stance, (engagementStances.get(directive.stance) ?? 0) + 1);
            for (const id of directive.medics ?? []) {
                if (assignedMedics.has(id)) multipleMedicAssignments++;
                assignedMedics.add(id);
            }
        }
        for (const fighter of own.filter(canAttack)) {
            const hostile = enemies.filter(unit => range(fighter, unit) <= 3);
            if (!hostile.some(canAttack)) continue;
            const friendly = own.filter(unit => range(fighter, unit) <= 3);
            const deficit = hostile.length - friendly.length;
            const covered = friendly.some(unit => unit.id !== fighter.id && canHeal(unit));
            contactTicks++;
            if (deficit > 0) outnumbered++;
            if (covered) supported++;
            if (deficit > (peakDeficit?.deficit ?? 0)) {
                peakDeficit = { tick: frame.tick, unitId: fighter.id, friendly: friendly.length,
                    hostile: hostile.length, deficit, healerInRange: covered };
            }
        }

        const consecutive = previous?.tick === frame.tick - 1;
        if (!consecutive) pendingProbes = [];
        if (consecutive) {
            comparablePairs++;
            const current = new Map(frame.creeps.map(unit => [unit.id, unit]));
            const moved = new Map(previous.moves.filter(move => move.code === 0).map(move => [move.id, move]));
            const attempt = previous.maneuver;
            if (attempt?.applied && attempt.kind === "draw") {
                const bait = current.get(attempt.probe);
                const target = current.get(attempt.target);
                const before = previous.creeps.find(unit => unit.id === attempt.target);
                const step = moved.get(attempt.probe);
                probing.comparable++;
                if (step && bait?.x === step.x && bait?.y === step.y) probing.moveArrived++;
                if (attempt.origin && target && before && range(target, attempt.origin) < range(before, attempt.origin)) {
                    probing.targetApproached++;
                }
                pendingProbes.push({ target: attempt.target, expires: previous.tick + 6 });
            }
            pendingProbes = pendingProbes.filter(probe => probe.expires >= frame.tick);
            if (maneuver?.applied && maneuver.kind === "concentrate") {
                const probe = pendingProbes.findIndex(item => item.target === maneuver.target);
                if (probe !== -1) {
                    probing.followedByConcentration++;
                    pendingProbes.splice(probe, 1);
                }
            }
            for (const move of previous.moves) {
                const after = current.get(move.id);
                if (move.code !== 0 || !after) continue;
                movesComparable++;
                if (after.x === move.x && after.y === move.y) movesArrived++;
            }
            let ownLoss = 0;
            let enemyLoss = 0;
            for (const unit of previous.creeps) {
                const after = current.get(unit.id);
                const directive = previous.directives.get(unit.id);
                if (directive?.stance === "recover" && unit.my === true) {
                    recovery.comparable++;
                    if (unit.fatigue > 0) recovery.fatigued++;
                    const move = moved.get(unit.id);
                    if (move) recovery.moveAccepted++;
                    if (move && after?.x === move.x && after?.y === move.y) recovery.moveArrived++;
                    if (!after) recovery.disappeared++;
                    const loss = Math.max(0, unit.hits - (after?.hits ?? 0));
                    if (loss > (largestRecoveryLoss?.hitsLost ?? 0)) largestRecoveryLoss = {
                        tick: frame.tick, directiveTick: previous.tick, unitId: unit.id,
                        hitsLost: loss, disappeared: !after, assignedMedics: directive.medics?.length ?? 0
                    };
                }
                if (!after) {
                    if (unit.my === true) ownDisappeared++;
                    else if (unit.my === false) enemyDisappeared++;
                    continue;
                }
                const loss = Math.max(0, unit.hits - after.hits);
                if (unit.my === true) ownLoss += loss;
                else if (unit.my === false) enemyLoss += loss;
            }
            ownLostHits += ownLoss;
            enemyLostHits += enemyLoss;
            if (ownLoss > (peakHitLoss?.ownLoss ?? 0)) peakHitLoss = { tick: frame.tick, ownLoss, enemyLoss };
        }

        let rateDifference;
        if (isControl && frame.flags.length > 0 && frame.flags.every(flag => Number.isFinite(flag.scorePerTick))) {
            const rate = side => Math.min(25, frame.flags.filter(flag => flag.my === side)
                .reduce((total, flag) => total + flag.scorePerTick, 0));
            const ownRate = rate(true);
            const enemyRate = rate(false);
            flagTicks++;
            ownRateSum += ownRate;
            enemyRateSum += enemyRate;
            rateDifference = ownRate - enemyRate;
            if (rateDifference > 0) ownLeadTicks++;
            const swing = previous?.rateDifference - rateDifference;
            if (consecutive && swing > (worstRateSwing?.swing ?? 0)) {
                worstRateSwing = { tick: frame.tick, swing, from: previous.rateDifference, to: rateDifference };
            }
        }
        previous = { tick: frame.tick, creeps: frame.creeps, moves: frame.moves, rateDifference, directives, maneuver };
    }

    const strategy = {
        summary: flagTicks ? `按 ${flagTicks} 个有效旗帜帧估算控图速率` : "无可计算的旗帜战略数据",
        observedGoalUnitTicksByPurpose: Object.fromEntries(purposeCounts),
        observedFlagTicks: flagTicks,
        ownFlagRateLeadTicks: ownLeadTicks,
        meanOwnFlagPointsPerTick: flagTicks ? round(ownRateSum / flagTicks) : null,
        meanEnemyFlagPointsPerTick: flagTicks ? round(enemyRateSum / flagTicks) : null,
        flagRateLeadScore: percent(ownLeadTicks, flagTicks),
        observedFlagRateDifferenceSum: flagTicks ? round(ownRateSum - enemyRateSum) : null,
        ...(battlefield ? { openingBattlefield: battlefield, openingBattlefieldHistory: siteHistory } : {}),
        ...(openingPostures.length ? { openingPostures } : {}),
        worstRateSwing
    };
    const tactics = {
        summary: contactTicks ? `覆盖 ${contactTicks} 个接战单位·tick，其中 ${outnumbered} 个局部人数落后`
            : "未观测到符合距离口径的接战",
        contactUnitTicks: contactTicks, outnumberedUnitTicks: outnumbered, healerCoveredUnitTicks: supported,
        localNumbersScore: percent(contactTicks - outnumbered, contactTicks),
        healerCoverageScore: percent(supported, contactTicks), peakLocalDeficit: peakDeficit,
        comparablePairs, ownObservedHitsLost: ownLostHits, enemyObservedHitsLost: enemyLostHits,
        observedHealthExchangeScore: percent(enemyLostHits, ownLostHits + enemyLostHits), ownDisappeared, enemyDisappeared,
        movesAccepted, movesComparable, movesArrived, movesUnverifiable: movesAccepted - movesComparable,
        movementArrivalScore: percent(movesArrived, movesComparable),
        ...(Object.keys(maneuvers).length ? { maneuver: { phases: maneuvers, probing } } : {}),
        ...(assessedEngagementTicks ? { engagement: {
            assessedEngagementTicks, unitTicksByStance: Object.fromEntries(engagementStances),
            multipleMedicAssignments, recovery, largestRecoveryLoss
        } } : {})
    };

    const windows = [];
    const candidates = [
        [peakHitLoss, "largest-own-health-loss", 8, 5],
        [largestRecoveryLoss, "largest-loss-after-recovery-order", 8, 5],
        [peakDeficit, "largest-local-numbers-deficit", 8, 6],
        [worstRateSwing, "largest-flag-rate-drop", 6, 8],
        [firstAttack, "first-observed-attack", 8, 5]
    ];
    for (const [event, reason, before, after] of candidates) {
        if (!event || !byTick.has(event.tick)) continue;
        let from = event.tick;
        let through = event.tick;
        while (from > event.tick - before && byTick.has(from - 1)) from--;
        while (through < event.tick + after && byTick.has(through + 1)) through++;
        const merged = {
            from, through, events: [{ reason, ...event }],
            clipped: from > event.tick - before || through < event.tick + after
        };
        for (let index = windows.length - 1; index >= 0; index--) {
            const window = windows[index];
            if (window.through < merged.from || window.from > merged.through) continue;
            merged.from = Math.min(merged.from, window.from);
            merged.through = Math.max(merged.through, window.through);
            merged.clipped ||= window.clipped;
            merged.events.unshift(...window.events);
            windows.splice(index, 1);
        }
        windows.push(merged);
    }
    windows.sort((a, b) => candidates.findIndex(([, reason]) => reason === a.events[0].reason) -
        candidates.findIndex(([, reason]) => reason === b.events[0].reason));
    return { strategy, tactics, recommendedTickRanges: windows };
}
