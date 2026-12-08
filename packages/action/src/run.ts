import {buildPriceHistory, parsePriceHistory, renderComment, snapshotFrom} from "./comment";
import {price, explainSize, loadConfig, reachesFailOn, renderBreakdown, type PrFile} from "@proquo/core";
import {findStickyComment, upsertStickyComment, type IssueCommentsApi} from "./sticky";
import {syncTierLabel, type IssuesLabelsApi} from "./labels";

export interface RunDeps {
    listPrFiles(): Promise<PrFile[]>;

    comments: IssueCommentsApi;
    labels: IssuesLabelsApi;
    target: {owner: string; repo: string; issueNumber: number};
    now: () => Date;
    logGroup(title: string, lines: string[]): void;
    warn(message: string): void;
    fail(message: string): void;
    writeSummary(markdown: string): Promise<void>;
    notice(message: string): void;
}

function isForbidden(error: unknown): boolean {
    return typeof error === "object" && error !== null && (error as {status?: unknown}).status === 403;
}

export async function run(deps: RunDeps): Promise<void> {
    const config = loadConfig(process.cwd());
    const files = await deps.listPrFiles();
    const explanation = explainSize(files, config);
    const size = explanation.size;
    deps.logGroup("proquo: calculation breakdown", renderBreakdown(explanation));
    const computedPrice = price(size.effectiveLines);
    const existing = await findStickyComment(deps.comments, deps.target);
    const existingHistory = existing ? parsePriceHistory(existing.body) : null;
    const snapshot = snapshotFrom(computedPrice, size, deps.now().toISOString());
    const history = buildPriceHistory(existingHistory, snapshot);
    const previousPrice = existingHistory?.current ?? null;
    const body = renderComment(size, computedPrice, history, previousPrice);
    let commented = true;
    try {
        await upsertStickyComment(deps.comments, deps.target, body, existing);
    } catch (error) {
        if (!isForbidden(error)) throw error;
        commented = false;
    }

    if (commented) {
        try {
            await syncTierLabel(deps.labels, deps.target, computedPrice.tier);
        } catch (error) {
            deps.warn(`proquo: failed to sync tier label — ${error instanceof Error ? error.message : String(error)}`);
        }
    } else {
        await deps.writeSummary(body);
        deps.notice(
            `proquo: ${size.effectiveLines} effective lines — about ` +
                `${computedPrice.lowerMinutes}–${computedPrice.upperMinutes} min of review. ` +
                `The token can't comment on this pull request, so the price card is in the job summary.`,
        );
    }

    if (reachesFailOn(computedPrice.tier, config.failOn)) {
        deps.fail(
            `proquo: ${size.effectiveLines} effective lines puts this pull request ` +
                `in the ${computedPrice.tier} tier, and .proquo.yml sets failOn: ${config.failOn}`,
        );
    }
}
