import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { In, LessThan, Repository } from 'typeorm';
import {
  BaseMaterial,
  CraftClaim,
  CraftClaimItem,
  CraftClaimStatus,
  CrafterBulkDiscount,
  TrustedCrafterCode,
  effectivePriceOf,
  generateReadableCode,
} from '@ff14/entities';
import { CreateCraftClaimDto, CreateCraftClaimItemDto } from './dto/create-craft-claim.dto';
import { UpdateClaimStatusDto } from './dto/update-claim-status.dto';

@Injectable()
export class ClaimsService {
  private readonly logger = new Logger(ClaimsService.name);

  /** An open basket: still appendable and self-cancellable. */
  private static readonly OPEN_STATUSES: CraftClaimStatus[] = [
    'pending',
    'confirmed',
  ];

  /** A pending claim holds its materials for this long before auto-cancelling. */
  private static readonly PENDING_TTL_MS = 60 * 60 * 1000;

  constructor(
    @InjectRepository(CraftClaim)
    private readonly claimRepo: Repository<CraftClaim>,
    @InjectRepository(BaseMaterial)
    private readonly materialRepo: Repository<BaseMaterial>,
    @InjectRepository(CrafterBulkDiscount)
    private readonly bonusRepo: Repository<CrafterBulkDiscount>,
    @InjectRepository(TrustedCrafterCode)
    private readonly trustedRepo: Repository<TrustedCrafterCode>,
  ) {}

  private async resolveBonusPct(totalUnits: number): Promise<number> {
    const tiers = await this.bonusRepo.find();
    const matching = tiers
      .filter((t) => totalUnits >= t.threshold)
      .sort((a, b) => b.threshold - a.threshold)[0];
    return matching ? Number(matching.discountPercent) || 0 : 0;
  }

  /**
   * Claim entry point: one open basket per crafter. A claim either appends to
   * the crafter's existing basket (trusted code → looked up by the name on the
   * code, so it follows them across browsers; otherwise by the basket code the
   * client remembers) or creates a fresh one. Prices and the bulk bonus tier
   * are snapshotted per line at claim time, so the payout never shifts afterwards.
   */
  async create(dto: CreateCraftClaimDto): Promise<CraftClaim> {
    // Trusted crafters (named access code from the admin panel) skip confirmation —
    // their claims are born confirmed with the name attached to the code, so the
    // pending-TTL cron never touches them and admin-labelled crafters can't misname.
    const trusted = await this.matchTrustedCode(dto.accessCode);

    const basket = trusted
      ? await this.findOpenBasket({ nickname: trusted.name })
      : dto.claimCode
        ? await this.findOpenBasket({ claimCode: dto.claimCode.trim().toUpperCase() })
        : null;
    if (basket) {
      if (trusted && basket.status === 'pending') {
        // Code proves who they are — an old pending basket stops holding its TTL.
        basket.status = 'confirmed';
        basket.confirmedAt = new Date();
      }
      return this.appendToBasket(basket, dto.items);
    }

    const priced = await this.priceLines(this.mergeQuantities(dto.items));

    const subtotal = priced.reduce((sum, p) => sum + p.lineTotal, 0);
    const totalUnits = priced.reduce((sum, p) => sum + p.quantity, 0);
    const bonusPct = await this.resolveBonusPct(totalUnits);
    const bonusAmount = Math.round(subtotal * (bonusPct / 100));

    return this.claimRepo.save(
      this.claimRepo.create({
        claimCode: await generateReadableCode('CLM', 3, (code) =>
          this.claimRepo.exist({ where: { claimCode: code } }),
        ),
        nickname: trusted ? trusted.name : dto.nickname.trim(),
        status: trusted ? 'confirmed' : 'pending',
        confirmedAt: trusted ? new Date() : null,
        subtotal,
        bonusPct,
        bonusAmount,
        total: subtotal + bonusAmount,
        items: priced,
      }),
    );
  }

  /** Merge duplicate material entries into a single line each. */
  private mergeQuantities(items: CreateCraftClaimItemDto[]): Map<string, number> {
    const quantities = new Map<string, number>();
    for (const item of items) {
      quantities.set(item.materialId, (quantities.get(item.materialId) ?? 0) + item.quantity);
    }
    return quantities;
  }

  /** Price a quantity map with the materials' current effective prices. */
  private async priceLines(quantities: Map<string, number>) {
    const materialIds = [...quantities.keys()];
    const materials = await this.materialRepo.find({ where: { id: In(materialIds) } });
    if (materials.length !== materialIds.length) {
      throw new BadRequestException('One or more selected materials do not exist');
    }
    const materialById = new Map(materials.map((m) => [m.id, m]));

    return [...quantities.entries()].map(([materialId, quantity]) => {
      const mat = materialById.get(materialId)!;
      const unitPrice = effectivePriceOf(mat);
      return {
        materialId,
        materialName: mat.name,
        quantity,
        unitPrice,
        lineTotal: unitPrice * quantity,
      };
    });
  }

  private findOpenBasket(where: { nickname: string } | { claimCode: string }): Promise<CraftClaim | null> {
    return this.claimRepo.findOne({
      where: { ...where, status: In(ClaimsService.OPEN_STATUSES) },
      order: { createdAt: 'DESC' },
    });
  }

  /**
   * Appends new materials to an open basket. Existing lines keep their price
   * snapshot, added lines are priced now; a material already in the basket
   * becomes a second line rather than repricing the old one. createdAt stays
   * untouched, so the pending TTL runs from the FIRST item, not the last.
   */
  private async appendToBasket(
    basket: CraftClaim,
    items: CreateCraftClaimItemDto[],
  ): Promise<CraftClaim> {
    const priced = await this.priceLines(this.mergeQuantities(items));

    const lines = [...(basket.items ?? []), ...(priced as CraftClaimItem[])];
    const subtotal = lines.reduce((sum, p) => sum + p.lineTotal, 0);
    const totalUnits = lines.reduce((sum, p) => sum + p.quantity, 0);
    const bonusPct = await this.resolveBonusPct(totalUnits);
    const bonusAmount = Math.round(subtotal * (bonusPct / 100));

    basket.items = lines;
    basket.subtotal = subtotal;
    basket.bonusPct = bonusPct;
    basket.bonusAmount = bonusAmount;
    basket.total = subtotal + bonusAmount;
    return this.claimRepo.save(basket);
  }

  /** Client sync: the crafter's current open basket, for trusted codes and known basket codes. */
  async findBasket(accessCode?: string, claimCode?: string): Promise<CraftClaim | null> {
    const trusted = await this.matchTrustedCode(accessCode);
    if (trusted) return this.findOpenBasket({ nickname: trusted.name });
    if (claimCode?.trim()) {
      return this.findOpenBasket({ claimCode: claimCode.trim().toUpperCase() });
    }
    return null;
  }

  private async matchTrustedCode(accessCode?: string): Promise<TrustedCrafterCode | null> {
    const code = accessCode?.trim().toUpperCase();
    if (!code) return null;
    return this.trustedRepo.findOne({ where: { code } });
  }

  async listTrustedCodes(): Promise<TrustedCrafterCode[]> {
    return this.trustedRepo.find({ order: { createdAt: 'DESC' } });
  }

  /** Issues a new per-crafter code; the name is what the client site auto-fills. */
  async createTrustedCode(name: string): Promise<TrustedCrafterCode> {
    const code = await generateReadableCode('TRU', 2, (candidate) =>
      this.trustedRepo.exist({ where: { code: candidate } }),
    );
    return this.trustedRepo.save(this.trustedRepo.create({ code, name: name.trim() }));
  }

  /** Public FE lookup: the code itself is the secret, so knowing one proves trust. */
  async lookupTrustedName(code: string): Promise<string> {
    const row = await this.matchTrustedCode(code);
    if (!row) throw new NotFoundException('Access code not recognised');
    return row.name;
  }

  /** Revokes a code; claims already made under it are untouched. */
  async revokeTrustedCode(id: string): Promise<void> {
    const { affected } = await this.trustedRepo.delete({ id });
    if (!affected) throw new NotFoundException(`Trusted code "${id}" not found`);
  }

  /**
   * Pending claims reserve materials for one hour; after that they are
   * cancelled here (every 5 min, so a claim may linger reserved for up to
   * ~5 extra minutes). shortcut: 5-min granularity, upgrade to per-claim
   * timers only if crafters complain about the grace window.
   */
  @Cron('0 */5 * * * *')
  async cancelExpiredPending(): Promise<void> {
    const cutoff = new Date(Date.now() - ClaimsService.PENDING_TTL_MS);
    const { affected } = await this.claimRepo.update(
      { status: 'pending', createdAt: LessThan(cutoff) },
      { status: 'cancelled' },
    );
    if (affected) {
      this.logger.log(`Auto-cancelled ${affected} expired pending claim(s)`);
    }
  }

  async findByCode(code: string): Promise<CraftClaim> {
    const claim = await this.claimRepo.findOne({
      where: { claimCode: code.trim().toUpperCase() },
    });
    if (!claim) throw new NotFoundException(`Claim "${code}" not found`);
    return claim;
  }

  async cancelByCode(code: string): Promise<CraftClaim> {
    const claim = await this.findByCode(code);
    if (!ClaimsService.OPEN_STATUSES.includes(claim.status)) {
      throw new BadRequestException(
        claim.status === 'cancelled'
          ? 'This claim is already cancelled'
          : 'Completed claims can no longer be cancelled',
      );
    }
    claim.status = 'cancelled';
    return this.claimRepo.save(claim);
  }

  async completeByCode(code: string): Promise<CraftClaim> {
    const claim = await this.findByCode(code);
    if (claim.status !== 'confirmed') {
      throw new BadRequestException(
        'Only confirmed claims can be marked as completed — wait for the confirmation first',
      );
    }
    claim.status = 'completed';
    claim.completedAt = new Date();
    return this.claimRepo.save(claim);
  }

  async findAll(statuses?: CraftClaimStatus[]): Promise<{ items: CraftClaim[]; total: number }> {
    const qb = this.claimRepo
      .createQueryBuilder('c')
      .leftJoinAndSelect('c.items', 'items');
    if (statuses?.length) {
      qb.where('c.status IN (:...statuses)', { statuses });
    }
    const [items, total] = await qb
      .orderBy('c.createdAt', 'DESC')
      .addOrderBy('items.id', 'ASC')
      .getManyAndCount();
    return { items, total };
  }

  async confirmById(id: string): Promise<CraftClaim> {
    const claim = await this.claimRepo.findOne({ where: { id } });
    if (!claim) throw new NotFoundException(`Claim "${id}" not found`);
    if (claim.status !== 'pending') {
      throw new BadRequestException('Only pending claims can be confirmed');
    }
    claim.status = 'confirmed';
    claim.confirmedAt = new Date();
    return this.claimRepo.save(claim);
  }

  async updateStatus(id: string, dto: UpdateClaimStatusDto): Promise<CraftClaim> {
    const claim = await this.claimRepo.findOne({ where: { id } });
    if (!claim) throw new NotFoundException(`Claim "${id}" not found`);
    claim.status = dto.status;
    if (dto.status === 'confirmed') claim.confirmedAt = new Date();
    if (dto.status === 'completed') claim.completedAt = new Date();
    return this.claimRepo.save(claim);
  }

  /** Admin cancel — keeps the row so the code stays resolvable for the crafter. */
  async cancelByAdmin(id: string): Promise<CraftClaim> {
    const claim = await this.claimRepo.findOne({ where: { id } });
    if (!claim) throw new NotFoundException(`Claim "${id}" not found`);
    if (claim.status === 'cancelled') return claim;
    claim.status = 'cancelled';
    return this.claimRepo.save(claim);
  }
}
