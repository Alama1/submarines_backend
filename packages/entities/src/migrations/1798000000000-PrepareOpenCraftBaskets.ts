import { MigrationInterface, QueryRunner } from "typeorm";

/**
 * Basket prep for the one-basket-per-crafter model. Existing open (pending /
 * confirmed) claims were created stacked on top of each other before the
 * feature shipped, so for each TRUSTED crafter (nickname resolves to an access
 * code — untrusted nicknames are left alone to avoid merging strangers):
 *   1. align the claim nickname with the name on the code (basket lookup key),
 *   2. merge all their open claims into the newest one (the basket the client
 *      will show), moving the items over and re-snapshotting the payout,
 *   3. cancel the absorbed duplicates so their codes stop reserving materials.
 * Idempotent: once every crafter has a single open basket it changes nothing.
 */
export class PrepareOpenCraftBaskets1798000000000 implements MigrationInterface {
    name = 'PrepareOpenCraftBaskets1798000000000'

    public async up(queryRunner: QueryRunner): Promise<void> {
        // 1. Nicknames -> code names (case drift, then the prod-specific
        //    "TheDarkStory" claim under the "TDS_TheDarkStory" code).
        await queryRunner.query(`
            UPDATE "craft_claims" c
            SET "nickname" = t."name"
            FROM "trusted_crafter_codes" t
            WHERE lower(t."name") = lower(c."nickname")
              AND c."status" IN ('pending', 'confirmed')
              AND c."nickname" IS DISTINCT FROM t."name"
        `);
        await queryRunner.query(`
            UPDATE "craft_claims"
            SET "nickname" = 'TDS_TheDarkStory'
            WHERE lower("nickname") = 'thedarkstory'
              AND "status" IN ('pending', 'confirmed')
              AND "nickname" <> 'TDS_TheDarkStory'
        `);

        // 2. One open basket per trusted name: newest claim survives.
        await queryRunner.query(`
            CREATE TEMP TABLE _basket_merge ON COMMIT DROP AS
            WITH ot AS (
                SELECT c."id", c."created_at", lower(c."nickname") AS "nkey"
                FROM "craft_claims" c
                WHERE c."status" IN ('pending', 'confirmed')
                  AND EXISTS (
                      SELECT 1 FROM "trusted_crafter_codes" t
                      WHERE lower(t."name") = lower(c."nickname")
                  )
            ),
            surv AS (
                SELECT DISTINCT ON ("nkey") "nkey", "id" AS "survivor"
                FROM ot
                ORDER BY "nkey", "created_at" DESC, "id" DESC
            )
            SELECT ot."id" AS "absorbed", surv."survivor" AS "target"
            FROM ot
            JOIN surv ON surv."nkey" = ot."nkey"
            WHERE ot."id" <> surv."survivor"
        `);
        await queryRunner.query(`
            UPDATE "craft_claim_items" i
            SET "claim_id" = m."target"
            FROM _basket_merge m
            WHERE i."claim_id" = m."absorbed"
        `);

        // 3. Re-snapshot the basket payout (existing item lines keep their prices).
        await queryRunner.query(`
            UPDATE "craft_claims" c
            SET "subtotal" = s."subtotal",
                "bonus_pct" = COALESCE(bt."percent", 0),
                "bonus_amount" = round(s."subtotal" * COALESCE(bt."percent", 0) / 100)::int,
                "total" = s."subtotal" + round(s."subtotal" * COALESCE(bt."percent", 0) / 100)::int,
                "updated_at" = now()
            FROM (
                SELECT i."claim_id",
                       sum(i."line_total")::int AS "subtotal",
                       sum(i."quantity")::int AS "units"
                FROM "craft_claim_items" i
                WHERE i."claim_id" IN (SELECT DISTINCT "target" FROM _basket_merge)
                GROUP BY i."claim_id"
            ) s
            LEFT JOIN LATERAL (
                SELECT d."discount_percent" AS "percent"
                FROM "crafter_bulk_discounts" d
                WHERE d."threshold" <= s."units"
                ORDER BY d."threshold" DESC
                LIMIT 1
            ) bt ON TRUE
            WHERE c."id" = s."claim_id"
        `);

        // 4. Absorbed duplicates are cancelled — their materials now reserve
        //    under the surviving basket's code.
        await queryRunner.query(`
            UPDATE "craft_claims"
            SET "status" = 'cancelled', "updated_at" = now()
            WHERE "id" IN (SELECT "absorbed" FROM _basket_merge)
        `);
    }

    public async down(): Promise<void> {
        // Data-only prep for the basket feature — the merged payout history
        // cannot be un-merged, and claim identity lives in claim_code.
    }
}
