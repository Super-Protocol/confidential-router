import { type MigrationInterface, type QueryRunner, TableColumn } from 'typeorm';

/**
 * The per-second audio unit: one price column on `models`, and the quantity plus
 * its frozen price on `generations` (SUP-1128).
 *
 * `POST /v1/audio/transcriptions` is metered in seconds of speech rather than in
 * tokens, and that is a unit the schema had nowhere to put. Mapping minutes into
 * `promptTokens` would have needed no migration at all, which is exactly the
 * trap: the ledger and the Logs screen would then both report a token count
 * nothing had counted, for a route that produces none.
 *
 * Additive, defaulted to zero, nothing backfilled — and zero is the true value
 * rather than a placeholder. A model registered before this column serves no
 * audio route, so it costs nothing on one; a generation written before it
 * transcribed no audio, so it carried none. Both reads are what the entity
 * defaults already say, so the upgrade changes no answer anywhere.
 *
 * `capabilities` needs no change of its own: it is a `simple-json` text column
 * (`jsonColumn`), so `transcription` joining the union is a TypeScript and
 * GraphQL fact, not a database one. `migrations.spec.ts` would notice if it were
 * otherwise.
 *
 * `audioSeconds` is `real` and not an integer, for the reason the column's own
 * comment gives: the duration is a measurement, and the one place a rounding
 * decision is taken is the single `Math.ceil` in `metering/pricing.ts`.
 */
export class AudioTranscriptionPricing1761500000000 implements MigrationInterface {
  name = 'AudioTranscriptionPricing1761500000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.addColumn(
      'models',
      new TableColumn({ name: 'audioPerSecondMicros', type: 'bigint', isNullable: false, default: 0 }),
    );
    await queryRunner.addColumns('generations', [
      new TableColumn({ name: 'audioSeconds', type: 'real', isNullable: false, default: 0 }),
      new TableColumn({ name: 'audioPerSecondMicros', type: 'bigint', isNullable: false, default: 0 }),
    ]);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.dropColumns('generations', ['audioSeconds', 'audioPerSecondMicros']);
    await queryRunner.dropColumn('models', 'audioPerSecondMicros');
  }
}
