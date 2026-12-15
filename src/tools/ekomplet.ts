import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod/v4';
import {
  CREATE_TOOL_ANNOTATIONS,
  READ_TOOL_ANNOTATIONS,
  UNTRUSTED_CONTENT_NOTE,
  UNTRUSTED_RESULT_NOTE,
  WRITE_TOOL_ANNOTATIONS,
} from '../ekomplet/annotations.js';
import { assertAuditLogWritable, auditTarget, newRequestId, writeAuditEvent } from '../ekomplet/audit.js';
import { readOnlyClient, type UpstreamClient } from '../ekomplet/client.js';
import type { ActAs } from '../act-as.js';
import { EkompletHttpError, formatUnknownError, nestedFailureText, type SecretRedactor } from '../errors.js';
import type { FunctionId } from '../functions.js';
import { batchChangedNothing, batchItems, batchOutputShape, batchSummary, BatchRowNotSentError, type BatchOutcome } from '../batch.js';
import {
  checkInputPolicy,
  checkToolPolicy,
  isToolDisabled,
  redactInScope,
  runInCallScope,
  TOOL_PREFIX,
  validatePolicyConfig,
} from '../ekomplet/policy.js';
import {
  asObject,
  camelKeys,
  compact,
  dateSchema,
  dateTime,
  dateTimeSchema,
  EkompletUnknownOutcomeError,
  filterFor,
  guidSchema,
  idOf,
  intId,
  fileAnswer,
  listAll,
  listQuery,
  longText,
  money,
  myFitterId,
  num,
  oneProject,
  OPERATORS,
  P,
  pageShape,
  periodShape,
  projectNumberSchema,
  quantity,
  EkompletRefusedError,
  readAnswer,
  resolveProject,
  rowsOf,
  seg,
  sendRows,
  shortText,
  text,
  uniqueBy,
  WithProject,
  writeAnswer,
  type ChangeOutcome,
  type ProjectRef,
  type Row,
} from '../ekomplet/api.js';
import {
  deleteDraftInvoiceLines,
  deleteDraftInvoices,
  hoursSummary,
  hoursSummaryShape,
  missingHours,
  missingHoursShape,
  projectEconomy,
  projectEconomyShape,
} from '../ekomplet/economy.js';
import {
  currentHour,
  HOUR_LOOKUP_WINDOW,
  currentInvoiceLine,
  currentOfferLine,
  currentProjectBudget,
  mergedHourBody,
  mergedOfferLine,
  myHours,
  myHoursShape,
  offersToFollowUp,
  offersToFollowUpShape,
  overdueInvoices,
  overdueInvoicesShape,
  projectsOverBudget,
  projectsOverBudgetShape,
} from '../ekomplet/current.js';

type ToolAnnotations = typeof READ_TOOL_ANNOTATIONS | typeof WRITE_TOOL_ANNOTATIONS | typeof CREATE_TOOL_ANNOTATIONS;

/**
 * One upstream request a tool may make: `read` or `write`, the HTTP method
 * and the path template relative to the base URL (`{name}` marks a
 * caller-supplied segment). Published in the gateway tool catalog so a host
 * can see what each tool touches; keep it in step with the handler.
 */
export interface UpstreamOperation {
  access: 'read' | 'write';
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  path: string;
}

/** A client that carries the redactor of its instance (EkompletClient does). */
export interface RedactingClient extends UpstreamClient {
  readonly redactor: SecretRedactor;
}

/**
 * One definition per tool, shared by the MCP server and the gateway entry
 * point: same input schema, same handler, same policy and audit path.
 */
export interface ToolDefinition<S extends z.ZodRawShape = z.ZodRawShape> {
  /** MCP tool name (`ekomplet_*`). The gateway exposes it without the prefix. */
  name: string;
  title: string;
  description: string;
  inputShape: S;
  /** Strict object built from inputShape: unknown arguments are rejected. */
  inputSchema: z.ZodObject;
  /**
   * The fixed form of the tool's answer (MCP outputSchema), when it has one: the handler maps the vendor's response
   * into exactly this shape (src/ekomplet/invoices.ts has the conventions for amounts and dates). Declared on the MCP
   * server's tool and in the gateway catalog; an answer that does not fit is never refused, it goes on as text only
   * (mcpToolResult). Leave it out for a tool that passes the vendor's data on as it is.
   */
  outputShape?: z.ZodRawShape;
  /** Strict object built from outputShape. */
  outputSchema?: z.ZodObject;
  annotations: ToolAnnotations;
  /** Whether the result carries upstream content (vs. server metadata). */
  returnsUpstreamContent: boolean;
  /** Short human-readable summary used by the gateway result text. */
  summary: string;
  /** Every upstream request the handler may make. */
  upstream: readonly UpstreamOperation[];
  /**
   * True when the tool can read more than its name says: anything in the
   * system, chosen by the input (a generic get-by-path, a raw query).
   * Published as `broad` in the gateway catalog, so a host that grants tools
   * per role gives it only to roles that may read everything. Default false.
   */
  broad?: boolean;
  /**
   * A batch tool (src/batch.ts): its input has `items` with 1 to `maxItems` rows, and its answer one outcome per row.
   * `itemLogFields` names the fields of a row that a host may log per row before the call (ids and numbers, never
   * free text). Published as `batch` in the gateway catalog.
   */
  batch?: { maxItems: number; itemLogFields: readonly string[] };
  /**
   * The business functions the tool carries out against the vendor's API (src/functions.ts), published as `functions`
   * in the gateway catalog so a host can warn about segregation of duties. A read tool has `[]`. A write tool that
   * carries out none of them also has `[]`, with a comment saying so. A tool that does two (creates a supplier and sets
   * its bank details) names both.
   */
  functions: readonly FunctionId[];
  /**
   * Read-only tools (readOnlyHint) receive a client view that refuses
   * non-GET requests, so a mis-annotated tool cannot write.
   */
  handler: (client: UpstreamClient, input: z.infer<z.ZodObject<S>>) => Promise<unknown>;
}

function defineTool<S extends z.ZodRawShape>(definition: Omit<ToolDefinition<S>, 'inputSchema' | 'outputSchema'>): ToolDefinition {
  const description = definition.returnsUpstreamContent
    ? `${definition.description} ${UNTRUSTED_CONTENT_NOTE}`
    : definition.description;
  return {
    ...definition,
    description,
    inputSchema: z.strictObject(definition.inputShape),
    ...(definition.outputShape ? { outputSchema: z.strictObject(definition.outputShape) } : {}),
  } as unknown as ToolDefinition;
}

const id = (what: string) => intId.describe(`The ${what}'s id in E-Komplet.`);

/** One tool row of the table; `t` adds the prefix and the vendor name in the title. */
function t<S extends z.ZodRawShape>(
  name: string,
  title: string,
  definition: Omit<ToolDefinition<S>, 'name' | 'title' | 'inputSchema' | 'outputSchema' | 'returnsUpstreamContent' | 'summary'> & {
    summary?: string;
    returnsUpstreamContent?: boolean;
  },
): ToolDefinition {
  return defineTool({
    returnsUpstreamContent: true,
    summary: `${title}.`,
    ...definition,
    name: `${TOOL_PREFIX}${name}`,
    title: `${title} (E-Komplet)`,
  } as Omit<ToolDefinition<S>, 'inputSchema' | 'outputSchema'>);
}

const read = (path: string): UpstreamOperation => ({ access: 'read', method: 'GET', path });
const search = (path: string): UpstreamOperation => ({ access: 'read', method: 'POST', path });
const write = (method: UpstreamOperation['method'], path: string): UpstreamOperation => ({ access: 'write', method, path });

/** The filter of each kind of list, with the operators its endpoint takes (OPERATORS). */
const filter = filterFor(OPERATORS.all).optional();
const filterBasic = filterFor(OPERATORS.basic).optional();
const filterWithNull = filterFor(OPERATORS.withNull).optional();
const filterLedger = filterFor(OPERATORS.ledger).optional();
const CHANGE_NOTE = 'Requires write access on this instance.';

/* ------------------------------------------------------------------ setup lists */

/** The site's setup lists, read with ekomplet_list_setup: path, and whether the list is paged. */
const SETUP: Record<string, { path: string; byId: boolean; paged: boolean }> = {
  project_groups: { path: `${P}/projectgroups`, byId: true, paged: true },
  price_groups: { path: `${P}/pricegroups`, byId: true, paged: true },
  profit_groups: { path: `${P}/profitgroups`, byId: true, paged: true },
  employee_categories: { path: `${P}/fittercategories`, byId: true, paged: true },
  cost_codes: { path: `${P}/costcodes`, byId: true, paged: false },
  cost_code_templates: { path: `${P}/costcodetemplates`, byId: true, paged: false },
  sum_cost_codes: { path: `${P}/sumcostcodes`, byId: true, paged: false },
  departments: { path: `${P}/dimensiondepartments`, byId: true, paged: true },
  carriers: { path: `${P}/dimensioncarriers`, byId: true, paged: true },
  purposes: { path: `${P}/dimensionpurposes`, byId: true, paged: true },
  financial_years: { path: `${P}/financialyears`, byId: true, paged: true },
  calendar_categories: { path: `${P}/calendarevents/categories`, byId: false, paged: false },
  worksheet_status_templates: { path: `${P}/worksheets/secondarystatustemplates`, byId: false, paged: false },
  roles: { path: `${P}/roles`, byId: false, paged: false },
  deleted_entity_types: { path: `${P}/deletedentities/types`, byId: false, paged: false },
};
const SETUP_KINDS = Object.keys(SETUP) as [string, ...string[]];

/* ------------------------------------------------------------------ write rows */

const addressSchema = z.strictObject({
  address: shortText(200).optional(),
  address2: shortText(200).optional(),
  zipCode: shortText(20).optional(),
  city: shortText(100).optional(),
  countryCode: z.string().regex(/^[A-Za-z]{2}$/).optional().describe('Two-letter country code, for example DK.'),
});

const contactSchema = z.strictObject({
  id: intId.optional().describe('An existing contact person; leave out to create one.'),
  name: shortText(200).optional(),
  phone: shortText(50).optional(),
  email: z.string().trim().max(254).optional(),
});

const projectIdOrNumber = {
  projectId: id('project').optional().describe("The project's id in E-Komplet. Give it or projectNumber."),
  projectNumber: projectNumberSchema.optional(),
};

const hourRow = z.strictObject({
  employeeId: id('employee').describe('The employee (fitter) the hours are for.'),
  ...projectIdOrNumber,
  date: dateSchema.describe('The day of the work (YYYY-MM-DD).'),
  hours: z.number().finite().min(-24).max(24).describe('Hours, for example 7.5. A negative number corrects an earlier registration.'),
  employeeCategoryId: intId.optional().describe('The employee category (montørkategori), from ekomplet_list_setup employee_categories.'),
  hourRate: money.optional().describe('Hour rate; leave out to use the one E-Komplet sets.'),
  note: longText(1000).optional(),
  projectCostCodeId: intId.optional().describe("The cost code (art) on the project, when the hours go to one."),
});
type HourRow = z.infer<typeof hourRow>;

/**
 * The body of an hour registration. The date is sent as E-Komplet's other dates are (YYYY-MM-DDT00:00:00); its
 * documentation says the field "is serialised as dd-MM-yy", and fitterCategoryID and hourRate are not nullable there,
 * but they are left out when not given. Neither can be tried without a sandbox (docs/e-komplet-api.md, open questions).
 */
function hourBody(row: Omit<HourRow, 'projectId' | 'projectNumber'> & { projectId: number }, fitterHourId?: number) {
  return compact({
    fitterHourID: fitterHourId,
    date: dateTime(row.date),
    fitterID: row.employeeId,
    projectID: row.projectId,
    fitterCategoryID: row.employeeCategoryId,
    count: row.hours,
    hourRate: row.hourRate,
    note: row.note,
    projectCostCodeID: row.projectCostCodeId,
  });
}

const myHourRow = z.strictObject({
  ...projectIdOrNumber,
  date: dateSchema.describe('The day of the work (YYYY-MM-DD).'),
  hours: z.number().finite().min(0.25).max(24).describe('Hours, for example 7.5. To correct a registration, use ekomplet_update_my_hours.'),
  employeeCategoryId: intId.optional().describe('The employee category (montørkategori), when the site uses several.'),
  note: longText(1000).optional(),
  projectCostCodeId: intId.optional().describe('The cost code (art) on the project, when the hours go to one.'),
});

const worksheetRow = z.strictObject({
  ...projectIdOrNumber,
  employeeId: intId.optional().describe('The employee who does the work; 1 is E-Komplet\'s shared "common tasks".'),
  startDate: dateSchema.optional(),
  startTime: dateTimeSchema.optional().describe('Start time (YYYY-MM-DDTHH:MM).'),
  description: longText(4000).optional().describe('What is to be done.'),
  employeeNote: longText(2000).optional(),
  contactPersonId: intId.optional(),
  address: addressSchema.optional(),
  addressNote: longText(1000).optional(),
  contactNote: longText(1000).optional(),
  calendarEvent: z
    .strictObject({
      title: shortText(200).optional(),
      description: longText(2000).optional(),
      start: dateTimeSchema,
      end: dateTimeSchema,
      isAllDay: z.boolean().optional(),
      categoryId: intId.optional(),
      isLocked: z.boolean().optional().describe('A fixed appointment that cannot be moved.'),
      employeeIds: z.array(intId).max(50).optional(),
    })
    .optional()
    .describe('Put the worksheet in the calendar.'),
});
type WorksheetRow = z.infer<typeof worksheetRow>;

const worksheetUpdateRow = z.strictObject({
  worksheetId: id('worksheet'),
  employeeId: intId.optional(),
  projectId: intId.optional(),
  startDate: dateSchema.optional(),
  status: z.enum(['not_started', 'in_progress', 'partially_completed']).optional().describe('E-Komplet only lets the API set these three.'),
  description: longText(4000).optional(),
  employeeNote: longText(2000).optional(),
  projectCostCodeId: intId.optional(),
  addressId: intId.optional().describe('Use an existing work address.'),
  address: shortText(200).optional(),
  address2: shortText(200).optional(),
  zipCode: shortText(20).optional(),
  addressNote: longText(1000).optional(),
  contactPersonId: intId.optional().describe('Use an existing contact person.'),
  contactName: shortText(200).optional(),
  contactPhone: shortText(50).optional(),
  contactEmail: z.string().trim().max(254).optional(),
  contactNote: longText(1000).optional(),
});
type WorksheetUpdateRow = z.infer<typeof worksheetUpdateRow>;

const WORKSHEET_STATUS = { not_started: 0, in_progress: 1, partially_completed: 2 } as const;

const offerFields = {
  title: shortText(300).optional(),
  description: longText(8000).optional(),
  note: longText(4000).optional(),
  offerNumber: shortText(50).optional().describe('Leave out to take the next number in the site\'s series.'),
  customerId: intId.optional().describe('The customer (debitor). Not together with the quick customer fields.'),
  quickCustomerName: shortText(200).optional().describe('A customer without a debitor.'),
  quickCustomerEmail: z.string().trim().max(254).optional(),
  quickCustomerPhone: shortText(50).optional(),
  contactPersonId: intId.optional().describe("A contact person of the offer's customer."),
  responsibleAtCustomer: shortText(200).optional(),
  customerAddress: shortText(300).optional(),
  customerZipCodeId: intId.optional(),
  workAddress: shortText(300).optional(),
  workZipCodeId: intId.optional(),
  responsibleUserId: guidSchema.optional(),
  sellerId: intId.optional(),
  departmentId: intId.optional(),
  carrierId: intId.optional(),
  purposeId: intId.optional(),
  startDate: dateSchema.optional(),
  endDate: dateSchema.optional(),
  validUntilDate: dateSchema.optional(),
  followUpDate: dateSchema.optional(),
  offerInvoiceTypeId: intId.optional(),
  priceGroupId: intId.optional().describe('Not together with customerId: the price group then follows the customer.'),
  profitGroupId: intId.optional().describe('Not together with customerId.'),
  costCodeTemplateId: intId.optional(),
  paymentTermId: intId.optional(),
  cashDiscountId: intId.optional(),
};
type OfferFields = { [K in keyof typeof offerFields]?: z.infer<(typeof offerFields)[K]> };

function offerBody(input: OfferFields) {
  return compact({
    title: input.title,
    description: input.description,
    note: input.note,
    offerNumber: input.offerNumber,
    debtorID: input.customerId,
    quickCustomerName: input.quickCustomerName,
    quickCustomerEmail: input.quickCustomerEmail,
    quickCustomerPhone: input.quickCustomerPhone,
    associatedPersonID: input.contactPersonId,
    responsibleAtCustomer: input.responsibleAtCustomer,
    customerAddress: input.customerAddress,
    customerZipCodeID: input.customerZipCodeId,
    workAddress: input.workAddress,
    workZipCodeID: input.workZipCodeId,
    responsibleUserID: input.responsibleUserId,
    sellerID: input.sellerId,
    departmentID: input.departmentId,
    carrierID: input.carrierId,
    purposeID: input.purposeId,
    startDate: dateTime(input.startDate),
    endDate: dateTime(input.endDate),
    validUntilDate: dateTime(input.validUntilDate),
    followUpDate: dateTime(input.followUpDate),
    offerInvoiceTypeID: input.offerInvoiceTypeId,
    priceGroupID: input.priceGroupId,
    profitGroupID: input.profitGroupId,
    costCodeTemplateID: input.costCodeTemplateId,
    paymentTermID: input.paymentTermId,
    cashDiscountID: input.cashDiscountId,
  });
}

const LINE_TYPES = { work: 1, item: 2, standard_item: 3, subcontract: 4, free_text: 5, header: 6, blank: 7, subtotal: 8 } as const;
const CALCULATE_BY = ['price', 'profit', 'coverage'] as const;

const offerLineFields = {
  offerId: id('offer'),
  lineType: z.enum(Object.keys(LINE_TYPES) as [keyof typeof LINE_TYPES, ...Array<keyof typeof LINE_TYPES>]).describe('The kind of line.'),
  itemCode: shortText(100).optional(),
  description: longText(1000).optional().describe('Line text, usually the item name.'),
  longText: longText(8000).optional(),
  positionNumber: shortText(50).optional().describe('Position in the offer, for example 1.2.3.'),
  quantity: quantity.optional(),
  unitId: intId.optional(),
  grossPrice: money.optional().describe('List price per unit.'),
  purchaseDiscountPercent: z.number().min(-1000).max(100).optional(),
  salesPrice: money.optional().describe('Sales price per unit.'),
  saleDiscountPercent: z.number().min(-1000).max(100).optional(),
  vatTypeId: intId.optional(),
  profitPercent: z.number().min(-1000).max(100000).optional().describe('Avance in percent (with calculateBy profit).'),
  coveragePercent: z.number().min(-1000).max(100).optional().describe('Dækningsgrad in percent (with calculateBy coverage).'),
  calculateBy: z.enum(CALCULATE_BY).optional(),
  hourRate: money.optional().describe('Hour price on a work line.'),
  socialFee: money.optional(),
  ean: shortText(20).optional(),
  catalogId: z.number().int().positive().optional(),
  catalogItemGroupId: z.number().int().positive().optional(),
  employeeCategoryId: intId.optional(),
  costCodeId: intId.optional(),
  sumCostCodeId: intId.optional(),
  parentId: intId.optional().describe('The header or calculation line above it.'),
  isFixedAmount: z.boolean().optional(),
  insertAtTop: z.boolean().optional(),
};
const offerLineRow = z.strictObject(offerLineFields);
const offerLineUpdateRow = z.strictObject({ lineId: id('offer line'), ...z.strictObject(offerLineFields).partial().shape });
type OfferLineRow = z.infer<typeof offerLineRow>;

/** E-Komplet's own numbers for calculateBy (price, profit, coverage); its enum has more values for its editor. */
const CALCULATE_BY_VALUE = { price: 0, profit: 1, coverage: 2 } as const;

function offerLineBody(row: OfferLineRow, lineId?: number) {
  return compact({
    id: lineId,
    offerID: row.offerId,
    offerItemStateID: LINE_TYPES[row.lineType],
    itemCode: row.itemCode,
    description: row.description,
    longText: row.longText,
    positionNumber: row.positionNumber,
    unitCount: row.quantity,
    unitID: row.unitId,
    grossPrice: row.grossPrice,
    purchaseDiscountPercent: row.purchaseDiscountPercent,
    salesPrice: row.salesPrice,
    saleDiscountPercent: row.saleDiscountPercent,
    vatTypeID: row.vatTypeId,
    profit: row.profitPercent,
    coverage: row.coveragePercent,
    calculateBy: row.calculateBy === undefined ? undefined : CALCULATE_BY_VALUE[row.calculateBy],
    fitterRate: row.hourRate,
    socialFee: row.socialFee,
    ean: row.ean,
    catalogID: row.catalogId,
    catalogItemGroupID: row.catalogItemGroupId,
    fitterCategoryID: row.employeeCategoryId,
    costCodeID: row.costCodeId,
    sumCostCodeID: row.sumCostCodeId,
    parentID: row.parentId,
    isFixedAmount: row.isFixedAmount,
    insertAtTop: row.insertAtTop,
  });
}

const invoiceLineFields = {
  invoiceId: id('invoice').describe('A draft invoice (fakturagrundlag).'),
  name: shortText(500).describe('Line text.'),
  quantity: quantity.describe('Number of units.'),
  salesPrice: money.describe('Sales price per unit.'),
  saleDiscount: money.optional(),
  cost: money.optional().describe('Cost price per unit.'),
  unitId: intId.optional(),
  itemNumber: shortText(100).optional(),
  ean: shortText(20).optional(),
  vatTypeId: intId.optional(),
  financialAccountId: intId.optional(),
  ordering: z.number().int().min(0).max(100_000).optional(),
  orderDate: dateSchema.optional(),
};
const invoiceLineRow = z.strictObject(invoiceLineFields);
const invoiceLineUpdateRow = z.strictObject({
  lineId: id('invoice line'),
  ...z.strictObject(invoiceLineFields).partial().shape,
});
type InvoiceLineUpdateRow = z.infer<typeof invoiceLineUpdateRow>;

/**
 * An invoice line for a write: the line as E-Komplet has it now, with the given fields on top. PUT /invoiceLines writes
 * the line as it is sent, so every field E-Komplet's read model gives is sent back: text, quantity, price, cost, unit,
 * item number, account, date, the line's item state (itemStateId) and its three dimensions. The line's own invoice is
 * used, and a row naming another invoice is refused. A discount on the line is kept only when it is given again:
 * E-Komplet's answer does not say which of its discount fields the write takes. VAT type, EAN, ordering and the catalog
 * ids are not in E-Komplet's read model, so they are sent only when given (the tool's description says so).
 */
function mergedInvoiceLineBody(current: Record<string, unknown>, row: InvoiceLineUpdateRow) {
  const invoiceId = num(current.invoiceID) as number;
  if (row.invoiceId !== undefined && row.invoiceId !== invoiceId) {
    throw new BatchRowNotSentError('Not sent: that line belongs to another invoice than the one given.');
  }
  const discount = (num(current.discount) ?? 0) !== 0 || (num(current.itemDiscount) ?? 0) !== 0;
  if (discount && row.saleDiscount === undefined) {
    throw new BatchRowNotSentError('Not sent: the line has a discount; give saleDiscount as well, so it is not lost.');
  }
  return compact({
    itemID: row.lineId,
    invoiceId,
    name: row.name ?? text(current.itemName) ?? undefined,
    unitCount: row.quantity ?? num(current.amount) ?? undefined,
    salePrice: row.salesPrice ?? num(current.unitPrice) ?? undefined,
    saleDiscount: row.saleDiscount,
    cost: row.cost ?? num(current.cost) ?? undefined,
    unitId: row.unitId ?? num(current.unitID) ?? undefined,
    itemNumber: row.itemNumber ?? text(current.itemCode) ?? undefined,
    ean: row.ean,
    vatTypeId: row.vatTypeId,
    financialAccountId: row.financialAccountId ?? num(current.financialAccountID) ?? undefined,
    ordering: row.ordering,
    orderDate: dateTime(row.orderDate) ?? text(current.date) ?? undefined,
    itemStateId: num(current.itemStateID) ?? undefined,
    dimensionDepartmentId: num(current.dimensionDepartmentID) ?? undefined,
    dimensionCarrierId: num(current.dimensionCarrierID) ?? undefined,
    dimensionPurposeId: num(current.dimensionPurposeID) ?? undefined,
  });
}
type InvoiceLineRow = z.infer<typeof invoiceLineRow>;

function invoiceLineBody(row: InvoiceLineRow, lineId?: number) {
  return compact({
    itemID: lineId,
    invoiceId: row.invoiceId,
    name: row.name,
    unitCount: row.quantity,
    salePrice: row.salesPrice,
    saleDiscount: row.saleDiscount,
    cost: row.cost,
    unitId: row.unitId,
    itemNumber: row.itemNumber,
    ean: row.ean,
    vatTypeId: row.vatTypeId,
    financialAccountId: row.financialAccountId,
    ordering: row.ordering,
    orderDate: dateTime(row.orderDate),
  });
}

/** Lines of a draft invoice may only be added or changed while it is a draft: read just before the write. */
async function assertDraftInvoice(client: UpstreamClient, invoiceId: number): Promise<void> {
  const rows = rowsOf(readAnswer(await client.get(`${P}/invoices/${seg(invoiceId, 'invoiceId')}`)));
  const invoice = rows.find(row => row.id === invoiceId);
  if (!invoice || invoice.isDraft !== true) {
    throw new BatchRowNotSentError('Not sent: the invoice is not a draft (fakturagrundlag) on this site; a booked or sent invoice is not changed.');
  }
}

const projectItemRow = z.strictObject({
  description: shortText(500),
  itemNumber: shortText(100).optional(),
  quantity: quantity,
  price: money.optional().describe('Price per unit.'),
  unitId: intId.optional(),
});

const dimensionFields = {
  name: shortText(200).optional(),
  address: shortText(200).optional(),
  zip: shortText(20).optional(),
  city: shortText(100).optional(),
  phone: shortText(50).optional(),
  cvr: z.string().regex(/^\d{8}$/).optional(),
  externalName: shortText(200).optional(),
  country: shortText(100).optional(),
};
const DIMENSIONS = { department: 'dimensiondepartments', carrier: 'dimensioncarriers', purpose: 'dimensionpurposes' } as const;

const FILE_LIMIT_BYTES = 10 * 1024 * 1024;

/**
 * The kinds of file a project's documentation takes here: photos, PDFs, office documents, text and drawings, each with
 * the MIME types that fit its extension. Anything else (a program, a script, a web page) is refused before it is sent.
 */
const UPLOAD_TYPES: Record<string, readonly string[]> = {
  jpg: ['image/jpeg'],
  jpeg: ['image/jpeg'],
  png: ['image/png'],
  gif: ['image/gif'],
  webp: ['image/webp'],
  heic: ['image/heic', 'image/heif'],
  heif: ['image/heif', 'image/heic'],
  tif: ['image/tiff'],
  tiff: ['image/tiff'],
  bmp: ['image/bmp'],
  pdf: ['application/pdf'],
  doc: ['application/msword'],
  docx: ['application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  xls: ['application/vnd.ms-excel'],
  xlsx: ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
  txt: ['text/plain'],
  csv: ['text/csv', 'text/plain'],
  dwg: ['image/vnd.dwg', 'application/acad', 'application/octet-stream'],
  dxf: ['image/vnd.dxf', 'application/dxf', 'application/octet-stream'],
};

/** A file name without a folder: no slash, backslash, colon, control character or other character Windows refuses. */
const SAFE_FILE_NAME = /^(?!\.)(?!.*\.\.)[^\\/:*?"<>|\u0000-\u001f\u007f]{1,200}$/;

/** The upload's file name and MIME type, or why they are refused. */
function uploadProblem(fileName: string, mimeType: string): string | undefined {
  if (!SAFE_FILE_NAME.test(fileName)) return 'The file name must be a plain name without a folder, for example foto.jpg.';
  const extension = /\.([A-Za-z0-9]{1,8})$/.exec(fileName)?.[1]?.toLowerCase() ?? '';
  const allowed = UPLOAD_TYPES[extension];
  if (!allowed) return `Files of that kind are not uploaded here. Allowed: ${Object.keys(UPLOAD_TYPES).join(', ')}.`;
  if (!allowed.includes(mimeType.toLowerCase())) return `The MIME type does not fit the file name; for .${extension} use ${allowed.join(' or ')}.`;
  return undefined;
}

/** The answer of ekomplet_find_customers. */
const customerMatchShape = {
  query: z.string(),
  customers: z.array(
    z.strictObject({
      customerId: z.string().nullable(),
      customerNumber: z.string().nullable().describe('The debitor number.'),
      name: z.string().nullable(),
      cvr: z.string().nullable(),
      phone: z.string().nullable(),
      email: z.string().nullable(),
      balance: z.number().nullable().describe('The balance E-Komplet gives (debtorBalance), in the site currency.'),
      isBlocked: z.boolean().nullable().describe('Blocked (spærret) in E-Komplet.'),
    }),
  ),
  more: z.boolean().describe('True when more customers matched than are listed; narrow the query.'),
  truncated: z.boolean().describe('True when there were more customers than could be read; then some may be missing.'),
};

/** The answer of ekomplet_find_suppliers. Never bank details. */
const supplierMatchShape = {
  query: z.string(),
  suppliers: z.array(
    z.strictObject({
      supplierId: z.string().nullable(),
      supplierNumber: z.string().nullable(),
      name: z.string().nullable(),
      cvr: z.string().nullable(),
      phone: z.string().nullable(),
      email: z.string().nullable(),
    }),
  ),
  more: z.boolean().describe('True when more suppliers matched than are listed; narrow the query.'),
  truncated: z.boolean().describe('True when there were more suppliers than could be read; then some may be missing.'),
};

/**
 * Whether a customer or supplier row matches the query: part of one of its name or number fields (case ignored), or,
 * when the query has six digits or more, its CVR number or phone number (digits only, so "+45 12 34 56 78" matches).
 */
function matchesParty(row: Row, query: string, nameFields: readonly string[]): boolean {
  const wanted = query.trim().toLowerCase();
  if (nameFields.some(field => (text(row[field]) ?? '').toLowerCase().includes(wanted))) return true;
  const digits = query.replace(/\D/g, '');
  if (digits.length < 6) return false;
  const cvr = (text(row.cvr) ?? '').replace(/\D/g, '');
  const phone = (text(row.phone) ?? '').replace(/\D/g, '');
  return (cvr !== '' && (cvr === digits || cvr.endsWith(digits))) || (phone.length >= 6 && (phone.endsWith(digits) || digits.endsWith(phone)));
}

export const EKOMPLET_TOOLS: ToolDefinition[] = [
  /* ================================================================ site */
  t('get_site_info', 'Get Site Info', {
    description:
      "The company on this E-Komplet site: name, CVR, address and contact details. Also a quick check that the key and site name work. The logo and the company's bank details are left out.",
    inputShape: {},
    annotations: READ_TOOL_ANNOTATIONS,
    upstream: [read(`${P}/sitemetadata`)],
    functions: [],
    handler: async client => {
      const raw = await client.get(`${P}/sitemetadata`);
      // A refused key can come back as HTTP 200 with hasErrors; the check must not read that as a working key (#11).
      if (asObject(camelKeys(raw)).hasErrors === true) throw new EkompletRefusedError();
      const answer = asObject(readAnswer(raw));
      const data = asObject(answer.data);
      // No bank details (IBAN, SWIFT, FI type and code): no tool needs them, and none may choose who money goes to.
      const { logo: _logo, iban: _iban, swift: _swift, fiType: _fiType, fiCode: _fiCode, ...rest } = data;
      if (Object.keys(data).length) return rest;
      const { iban: _i, swift: _s, fiType: _t, fiCode: _c, ...plain } = answer;
      return plain;
    },
  }),
  t('list_setup', 'List Setup', {
    description:
      'Read one of the site\'s setup lists, or one entry by id: project groups, price groups, profit groups (avancegrupper), employee categories (montørkategorier), cost codes (arter), cost code templates, sum cost codes (sumarter), departments, carriers (bærere), purposes (formål), financial years, calendar categories, worksheet status templates, roles, or the kinds of deleted records. Use it to find the ids other tools ask for.',
    inputShape: {
      kind: z.enum(SETUP_KINDS).describe('Which list.'),
      id: intId.optional().describe('One entry by id (not for calendar_categories, worksheet_status_templates, roles, deleted_entity_types).'),
      search: shortText(200).optional().describe('Free text, for the lists that take it.'),
      isActive: z.boolean().optional().describe('Departments, carriers and purposes: only active or inactive ones.'),
      ...pageShape,
    },
    annotations: READ_TOOL_ANNOTATIONS,
    upstream: Object.values(SETUP).flatMap(entry =>
      entry.byId ? [read(entry.path), read(`${entry.path}/{id}`)] : [read(entry.path)],
    ),
    functions: [],
    handler: async (client, input) => {
      const entry = SETUP[input.kind] as (typeof SETUP)[string];
      if (input.id !== undefined) {
        if (!entry.byId) throw new Error('That list cannot be read by id; leave id out.');
        return readAnswer(await client.get(`${entry.path}/${seg(input.id, 'id')}`));
      }
      const query = entry.paged
        ? { page: input.page ?? 1, pagesize: input.pageSize ?? 100, search: input.search, isActive: input.isActive }
        : {};
      return readAnswer(await client.get(entry.path, query));
    },
  }),
  t('get_user_roles', 'Get User Roles', {
    description: "The roles one E-Komplet user has. The user id is the GUID E-Komplet gives users (for example an employee's userID).",
    inputShape: { userId: guidSchema },
    annotations: READ_TOOL_ANNOTATIONS,
    upstream: [read(`${P}/roles/user/{userId}`)],
    functions: [],
    handler: async (client, input) => readAnswer(await client.get(`${P}/roles/user/${seg(input.userId, 'userId')}`)),
  }),

  /* ================================================================ projects */
  t('list_projects', 'List Projects', {
    description:
      'Projects (sager), all kinds, closed and work in progress included, one page at a time. Filter on one field, for example {field: "ProjectReference", value: "2314"} or {field: "CustomerName", operator: "Contains", value: "Jensen"}. fromDate and toDate filter on the start date.',
    inputShape: {
      ...periodShape,
      filter,
      includeNotes: z.boolean().optional(),
      includeHours: z.boolean().optional().describe('Include the hours registered on each project.'),
      ...pageShape,
    },
    annotations: READ_TOOL_ANNOTATIONS,
    upstream: [read(`${P}/projects`)],
    functions: [],
    handler: async (client, input) =>
      readAnswer(
        await client.get(`${P}/projects`, {
          ...listQuery(input),
          includeNotes: input.includeNotes,
          includeFitterHours: input.includeHours,
        }),
      ),
  }),
  t('get_project', 'Get Project', {
    description:
      'One project by id, with its budget, expected values, cost codes, address, contact and the ids of its worksheets, invoices, purchase invoices and quality forms. Or by project number (reference), which gives the key dates (first and last order, hour registration and invoice).',
    inputShape: {
      projectId: intId.optional().describe("The project's id."),
      reference: shortText(50).optional().describe('The project number, instead of the id.'),
    },
    annotations: READ_TOOL_ANNOTATIONS,
    upstream: [read(`${P}/projects/id/{projectId}`), read(`${P}/projects/ref/{reference}`)],
    functions: [],
    handler: async (client, input) => {
      if ((input.projectId === undefined) === (input.reference === undefined)) {
        throw new Error('Give either projectId or reference.');
      }
      return input.projectId !== undefined
        ? readAnswer(await client.get(`${P}/projects/id/${seg(input.projectId, 'projectId')}`))
        : readAnswer(await client.get(`${P}/projects/ref/${seg(input.reference, 'reference')}`));
    },
  }),
  t('get_project_notes', 'Get Project Notes', {
    description: "A project's notes, with who wrote them and whether employees can see them.",
    inputShape: { projectId: id('project') },
    annotations: READ_TOOL_ANNOTATIONS,
    upstream: [read(`${P}/projects/{projectId}/notes`)],
    functions: [],
    handler: async (client, input) => readAnswer(await client.get(`${P}/projects/${seg(input.projectId, 'projectId')}/notes`)),
  }),
  t('get_project_budget', 'Get Project Budget', {
    description:
      "A project's budget (cost and sales, salary and sales budget lines) and its latest expected values (forventede værdier), optionally with the history of the expected values.",
    inputShape: {
      projectId: id('project'),
      includeHistory: z.boolean().optional().describe('Also the history of the expected values. A failed history read is reported in the result.'),
    },
    annotations: READ_TOOL_ANNOTATIONS,
    upstream: [
      read(`${P}/projects/budgets/{projectId}`),
      read(`${P}/projects/expectedvalues/latest/{projectId}`),
      read(`${P}/projects/expectedvalues/history/{projectId}`),
    ],
    functions: [],
    handler: async (client, input) => {
      const projectId = seg(input.projectId, 'projectId');
      const budget = readAnswer(await client.get(`${P}/projects/budgets/${projectId}`));
      const latest = await client
        .get(`${P}/projects/expectedvalues/latest/${projectId}`)
        .then(readAnswer, (error: unknown) => ({ error: nestedFailureText(error) }));
      if (!input.includeHistory) return { budget, expectedValues: latest };
      const history = await client
        .get(`${P}/projects/expectedvalues/history/${projectId}`)
        .then(readAnswer, (error: unknown) => ({ error: nestedFailureText(error) }));
      return { budget, expectedValues: latest, expectedValuesHistory: history };
    },
  }),
  t('get_project_economy', 'Get Project Economy', {
    description:
      "One project's economy in a fixed form: budget hours against registered hours (and how many are not billed yet), expected turnover, purchases and labour, cost and sales budget, coverage (dækningsgrad), and how many invoices, purchase invoices and worksheets it has. For questions like \"has the project used more hours than calculated?\".",
    inputShape: { projectId: id('project') },
    outputShape: projectEconomyShape,
    annotations: READ_TOOL_ANNOTATIONS,
    upstream: [search(`${P}/projects/search`)],
    functions: [],
    handler: async (client, input) => projectEconomy(client, input),
  }),
  t('find_projects_over_budget', 'Find Projects Over Budget', {
    description:
      'Open projects whose registered hours have reached a share of their budget hours (default 100 %), most over first: for "which projects are over the hours?". Projects without budget hours are counted but not listed. Reads up to 20,000 open projects with their hours.',
    inputShape: {
      thresholdPercent: z.number().min(1).max(1000).optional().describe('For example 80 for projects that have used 80 % of their hours. Default 100.'),
      responsible: shortText(200).optional().describe("Part of the project manager's name, to see only theirs."),
    },
    outputShape: projectsOverBudgetShape,
    annotations: READ_TOOL_ANNOTATIONS,
    upstream: [read(`${P}/projects`)],
    functions: [],
    handler: async (client, input) => projectsOverBudget(client, input),
  }),
  t('get_project_documentation', 'Get Project Documentation', {
    description: `The project's documentation as one file (base64), as E-Komplet gives it, by project id or project number. At most ${FILE_LIMIT_BYTES / 1024 / 1024} MB.`,
    inputShape: { ...projectIdOrNumber },
    annotations: READ_TOOL_ANNOTATIONS,
    upstream: [read(`${P}/projects/ref/{projectNumber}`), read(`${P}/projects/{projectId}/documentation`)],
    functions: [],
    handler: async (client, input) => {
      const { projectId, project } = await resolveProject(client, input);
      const file = fileAnswer(await client.getBinary(`${P}/projects/${seg(projectId, 'projectId')}/documentation`));
      return project ? { project, ...file } : file;
    },
  }),
  t('list_deleted', 'List Deleted Records', {
    description: 'Projects or hour registrations deleted in E-Komplet in a period: for keeping a report or another system in step.',
    inputShape: {
      kind: z.enum(['projects', 'hours']),
      fromDate: dateSchema.optional(),
      toDate: dateSchema.optional(),
      ...pageShape,
    },
    annotations: READ_TOOL_ANNOTATIONS,
    upstream: [read(`${P}/deletedentities/projects`), read(`${P}/deletedentities/fitterhours`)],
    functions: [],
    handler: async (client, input) =>
      readAnswer(
        await client.get(`${P}/deletedentities/${input.kind === 'projects' ? 'projects' : 'fitterhours'}`, listQuery(input, 'pageSize')),
      ),
  }),

  /* ================================================================ worksheets and calendar */
  t('list_worksheets', 'List Worksheets', {
    description:
      'Worksheets (arbejdssedler: the jobs and service visits on projects), one page at a time, with status, employee, work address and contact. Filter on one field, for example {field: "Description", operator: "Contains", value: "tavle"}. For the person\'s own worksheets use ekomplet_list_my_worksheets.',
    inputShape: { ...periodShape, filter: filterBasic, ...pageShape },
    annotations: READ_TOOL_ANNOTATIONS,
    upstream: [read(`${P}/worksheets`)],
    functions: [],
    handler: async (client, input) => readAnswer(await client.get(`${P}/worksheets`, listQuery(input))),
  }),
  t('get_worksheet', 'Get Worksheet', {
    description: 'One worksheet, optionally with its secondary statuses (the yes/no marks the site has set up).',
    inputShape: {
      worksheetId: id('worksheet'),
      includeStatuses: z.boolean().optional().describe('Also the secondary statuses. A failed read is reported in the result.'),
    },
    annotations: READ_TOOL_ANNOTATIONS,
    upstream: [read(`${P}/worksheets/{worksheetId}`), read(`${P}/worksheets/{worksheetId}/secondarystatuses`)],
    functions: [],
    handler: async (client, input) => {
      const path = `${P}/worksheets/${seg(input.worksheetId, 'worksheetId')}`;
      const worksheet = readAnswer(await client.get(path));
      if (!input.includeStatuses) return worksheet;
      const statuses = await client
        .get(`${path}/secondarystatuses`)
        .then(readAnswer, (error: unknown) => ({ error: nestedFailureText(error) }));
      return { worksheet, secondaryStatuses: statuses };
    },
  }),
  t('list_my_worksheets', 'List My Worksheets', {
    description:
      "The person's own worksheets: those where they are the responsible employee, in a period (default this calendar year, not the financial year; for a financial year give its dates from ekomplet_list_setup financial_years), one page at a time. Found by the person's email on their employee in E-Komplet. Only worksheets E-Komplet names with the person as responsible employee are shown; reads up to 20,000 worksheets in the period.",
    inputShape: { fromDate: dateSchema.optional(), toDate: dateSchema.optional(), ...pageShape },
    annotations: READ_TOOL_ANNOTATIONS,
    upstream: [read(`${P}/fitters`), read(`${P}/worksheets`)],
    functions: [],
    handler: async (client, input) => {
      const fitterId = await myFitterId(client);
      const year = new Date().toISOString().slice(0, 4);
      const fromDate = input.fromDate ?? `${year}-01-01`;
      const toDate = input.toDate ?? `${year}-12-31`;
      // E-Komplet does not document a search field for the employee, and a field it does not know is ignored, which
      // would give everyone's worksheets. So the list is read for the period and only the person's own are kept: a row
      // without a responsible employee, or with another one, is never shown (fail closed).
      const { rows, truncated } = await listAll(client, `${P}/worksheets`, {
        fromDate: `${fromDate}T00:00:00`,
        toDate: `${toDate}T23:59:59`,
      });
      const mine = rows.filter(row => idOf(row.responsibleFitterID) === String(fitterId));
      const page = input.page ?? 1;
      const size = input.pageSize ?? 100;
      const start = (page - 1) * size;
      return {
        fromDate,
        toDate,
        total: mine.length,
        currentPage: page,
        nextPage: start + size < mine.length ? page + 1 : null,
        data: mine.slice(start, start + size),
        truncated,
      };
    },
  }),
  t('list_calendar_events', 'List Calendar Events', {
    description: 'Calendar events (planned visits and appointments) in a period, one page at a time, or one event by id.',
    inputShape: { eventId: intId.optional(), ...periodShape, ...pageShape },
    annotations: READ_TOOL_ANNOTATIONS,
    upstream: [read(`${P}/calendarevents`), read(`${P}/calendarevents/{eventId}`)],
    functions: [],
    handler: async (client, input) =>
      input.eventId !== undefined
        ? readAnswer(await client.get(`${P}/calendarevents/${seg(input.eventId, 'eventId')}`))
        : readAnswer(await client.get(`${P}/calendarevents`, listQuery(input))),
  }),

  /* ================================================================ hours */
  t('list_hours', 'List Hours', {
    description:
      'Hour registrations in a period (default this calendar year, not the financial year; for a financial year give its dates from ekomplet_list_setup financial_years), one page at a time: employee, project, category, hours, approval, cost codes and costs. With includeTotals E-Komplet adds its own totals.',
    inputShape: {
      ...periodShape,
      includeTotals: z.boolean().optional(),
      ...pageShape,
    },
    annotations: READ_TOOL_ANNOTATIONS,
    upstream: [read(`${P}/paginatedfitterhours`)],
    functions: [],
    handler: async (client, input) =>
      readAnswer(
        await client.get(`${P}/paginatedfitterhours`, {
          ...listQuery(input, 'pageSize'),
          getAggregates: input.includeTotals ? 'true' : undefined,
        }),
      ),
  }),
  t('get_hours', 'Get Hours', {
    description:
      'Hour registrations by id (up to 200), or by free text in a period (default this calendar year). By id, every year is searched unless a period is given.',
    inputShape: {
      hourIds: z.array(intId).min(1).max(200).optional(),
      search: shortText(200).optional(),
      ...periodShape,
      ...pageShape,
    },
    annotations: READ_TOOL_ANNOTATIONS,
    upstream: [search(`${P}/fitterhours/query`)],
    functions: [],
    handler: async (client, input) =>
      readAnswer(
        await client.search(`${P}/fitterhours/query`, undefined, {
          ...listQuery({ ...input, filter: undefined }, 'pageSize'),
          // Without dates E-Komplet searches only this calendar year: an id from last year would not be found.
          ...(input.hourIds && !input.fromDate && !input.toDate && !input.updatedAfter ? HOUR_LOOKUP_WINDOW : {}),
          id: input.hourIds?.join(','),
        }),
      ),
  }),
  t('summarize_hours', 'Summarize Hours', {
    description:
      'Hours in a period added up per employee or per project, largest first, with how many are not approved yet. Optionally for one employee or one project. Reads up to 20,000 registrations.',
    inputShape: {
      fromDate: dateSchema,
      toDate: dateSchema,
      groupBy: z.enum(['employee', 'project']),
      employeeId: intId.optional(),
      projectId: intId.optional(),
    },
    outputShape: hoursSummaryShape,
    annotations: READ_TOOL_ANNOTATIONS,
    upstream: [read(`${P}/paginatedfitterhours`)],
    functions: [],
    handler: async (client, input) => hoursSummary(client, input),
  }),
  t('find_missing_hours', 'Find Missing Hours', {
    description:
      'Employees in planning (or in the week overview) whose registered hours in a period are under a minimum, fewest first: for "who has not handed in their hours for week 48?". It compares hours only: part time, holidays and absence are not known here, so give a minimum that fits the period, and read the answer as who to ask, not who is late.',
    inputShape: {
      fromDate: dateSchema,
      toDate: dateSchema,
      minimumHours: z.number().min(0.25).max(400).describe('For example 37 for a full week.'),
    },
    outputShape: missingHoursShape,
    annotations: READ_TOOL_ANNOTATIONS,
    upstream: [read(`${P}/fitters`), read(`${P}/paginatedfitterhours`)],
    functions: [],
    handler: async (client, input) => missingHours(client, input),
  }),
  t('list_my_hours', 'List My Hours', {
    description: "The person's own hour registrations in a period: each registration (id, day, project, hours, note, approved) and the sum per project. Found by the person's email on their employee.",
    inputShape: { fromDate: dateSchema, toDate: dateSchema },
    outputShape: myHoursShape,
    annotations: READ_TOOL_ANNOTATIONS,
    upstream: [read(`${P}/fitters`), read(`${P}/paginatedfitterhours`)],
    functions: [],
    handler: async (client, input) => {
      const employeeId = await myFitterId(client);
      return myHours(client, employeeId, input);
    },
  }),

  /* ================================================================ employees */
  t('list_employees', 'List Employees', {
    description: 'Employees (montører and others) with number, contact, position, start and end date, and whether they are in planning; or one by id.',
    inputShape: { employeeId: intId.optional() },
    annotations: READ_TOOL_ANNOTATIONS,
    upstream: [read(`${P}/fitters`), read(`${P}/fitters/{employeeId}`)],
    functions: [],
    handler: async (client, input) =>
      input.employeeId !== undefined
        ? readAnswer(await client.get(`${P}/fitters/${seg(input.employeeId, 'employeeId')}`))
        : readAnswer(await client.get(`${P}/fitters`)),
  }),

  /* ================================================================ customers, suppliers, contacts */
  t('list_customers', 'List Customers', {
    description: 'Customers (debitorer), one page at a time; or one by id or by customer number.',
    inputShape: {
      customerId: intId.optional(),
      customerNumber: z.number().int().positive().max(2_147_483_647).optional().describe('The debitor number, instead of the id.'),
      updatedAfter: dateTimeSchema.optional(),
      ...pageShape,
    },
    annotations: READ_TOOL_ANNOTATIONS,
    upstream: [read(`${P}/debtors`), read(`${P}/debtors/{customerId}`), read(`${P}/debtors/ref/{customerNumber}`)],
    functions: [],
    handler: async (client, input) => {
      if (input.customerId !== undefined) return readAnswer(await client.get(`${P}/debtors/${seg(input.customerId, 'customerId')}`));
      if (input.customerNumber !== undefined) {
        return readAnswer(await client.get(`${P}/debtors/ref/${seg(input.customerNumber, 'customerNumber')}`));
      }
      return readAnswer(await client.get(`${P}/debtors`, { page: input.page ?? 1, pagesize: input.pageSize ?? 100, updatedAfter: input.updatedAfter }));
    },
  }),
  t('list_suppliers', 'List Suppliers', {
    description: 'Suppliers (kreditorer, also wholesalers and subcontractors), one page at a time with free text; or one by id.',
    inputShape: {
      supplierId: intId.optional(),
      search: shortText(200).optional(),
      updatedAfter: dateTimeSchema.optional(),
      ...pageShape,
    },
    annotations: READ_TOOL_ANNOTATIONS,
    upstream: [read(`${P}/creditors`), read(`${P}/creditors/{supplierId}`)],
    functions: [],
    handler: async (client, input) =>
      input.supplierId !== undefined
        ? readAnswer(await client.get(`${P}/creditors/${seg(input.supplierId, 'supplierId')}`))
        : readAnswer(
            await client.get(`${P}/creditors`, {
              page: input.page ?? 1,
              pagesize: input.pageSize ?? 100,
              search: input.search,
              updatedAfter: input.updatedAfter,
            }),
          ),
  }),
  t('find_customers', 'Find Customers', {
    description:
      'Find customers (debitorer) by part of their name or search name, their CVR number or their phone number, in a fixed form: id, customer number, name, CVR, phone, email, balance and whether they are blocked. For "create a project for Demobyg" or "what does Demobyg owe?". Reads up to 20,000 customers.',
    inputShape: {
      query: shortText(200).describe('Part of the name, a CVR number or a phone number.'),
      limit: z.number().int().min(1).max(100).optional().describe('At most this many customers (default 20).'),
    },
    outputShape: customerMatchShape,
    annotations: READ_TOOL_ANNOTATIONS,
    upstream: [read(`${P}/debtors`)],
    functions: [],
    handler: async (client, input) => {
      // E-Komplet's debtor list has no search: it is read page by page and matched here.
      const { rows, truncated } = await listAll(client, `${P}/debtors`);
      const matches = rows.filter(row => matchesParty(row, input.query, ['debtorName', 'name', 'searchName']));
      const limit = input.limit ?? 20;
      return {
        query: input.query,
        customers: matches.slice(0, limit).map(row => ({
          customerId: idOf(row.id ?? row.debtorID),
          customerNumber: text(row.debtorReference ?? row.reference),
          name: text(row.debtorName ?? row.name),
          cvr: text(row.cvr),
          phone: text(row.phone),
          email: text(row.email),
          balance: num(row.debtorBalance),
          isBlocked: typeof row.debtorIsLocked === 'boolean' ? row.debtorIsLocked : null,
        })),
        more: matches.length > limit,
        truncated,
      };
    },
  }),
  t('find_suppliers', 'Find Suppliers', {
    description:
      "Find suppliers (kreditorer, also wholesalers and subcontractors) by part of their name, their number, CVR or phone, in a fixed form: id, number, name, CVR, phone and email. The supplier's bank details are never part of the answer.",
    inputShape: {
      query: shortText(200).describe('Part of the name or number, a CVR number or a phone number.'),
      limit: z.number().int().min(1).max(100).optional().describe('At most this many suppliers (default 20).'),
    },
    outputShape: supplierMatchShape,
    annotations: READ_TOOL_ANNOTATIONS,
    upstream: [read(`${P}/creditors`)],
    functions: [],
    handler: async (client, input) => {
      // E-Komplet's free-text search covers name and reference; CVR and phone are matched here on the rows it gives.
      const digits = input.query.replace(/[\s+-]/g, '');
      const byText = await listAll(client, `${P}/creditors`, { search: input.query });
      const { rows, truncated } = /^\d{6,}$/.test(digits) && byText.rows.length === 0 ? await listAll(client, `${P}/creditors`) : byText;
      const matches = rows.filter(row => matchesParty(row, input.query, ['name', 'creditorName', 'shortName', 'wholesalerNumber', 'reference', 'creditorReference']));
      const limit = input.limit ?? 20;
      return {
        query: input.query,
        suppliers: matches.slice(0, limit).map(row => ({
          supplierId: idOf(row.id ?? row.creditorID ?? row.wholesalerID),
          supplierNumber: text(row.wholesalerNumber ?? row.reference ?? row.creditorReference),
          name: text(row.name ?? row.creditorName),
          cvr: text(row.cvr),
          phone: text(row.phone),
          email: text(row.email),
        })),
        more: matches.length > limit,
        truncated,
      };
    },
  }),
  t('list_contacts', 'List Contacts', {
    description: 'Contact people: of a customer, a project or a worksheet, one by id, or all.',
    inputShape: {
      customerId: intId.optional(),
      projectId: intId.optional(),
      worksheetId: intId.optional(),
      contactId: intId.optional(),
    },
    annotations: READ_TOOL_ANNOTATIONS,
    upstream: [
      read(`${P}/associatedpeople`),
      read(`${P}/associatedpeople/{contactId}`),
      read(`${P}/associatedpeople/debtor/{customerId}`),
      read(`${P}/associatedpeople/project/{projectId}`),
      read(`${P}/associatedpeople/worksheet/{worksheetId}`),
    ],
    functions: [],
    handler: async (client, input) => readAnswer(await client.get(byOne('associatedpeople', input))),
  }),
  t('list_addresses', 'List Addresses', {
    description: 'Addresses: of a customer, a supplier, a project or a worksheet, one by id, or all.',
    inputShape: {
      customerId: intId.optional(),
      supplierId: intId.optional(),
      projectId: intId.optional(),
      worksheetId: intId.optional(),
      addressId: intId.optional(),
    },
    annotations: READ_TOOL_ANNOTATIONS,
    upstream: [
      read(`${P}/associatedaddresses`),
      read(`${P}/associatedaddresses/{addressId}`),
      read(`${P}/associatedaddresses/debtor/{customerId}`),
      read(`${P}/associatedaddresses/wholesaler/{supplierId}`),
      read(`${P}/associatedaddresses/project/{projectId}`),
      read(`${P}/associatedaddresses/worksheet/{worksheetId}`),
    ],
    functions: [],
    handler: async (client, input) => readAnswer(await client.get(byOne('associatedaddresses', input))),
  }),

  /* ================================================================ sales invoices */
  t('list_invoices', 'List Invoices', {
    description:
      'Sales invoices, credit notes, on-account (aconto) and final invoices, drafts (fakturagrundlag) included, one page at a time: amounts, due date, payment status (Ikke betalt, Delvist betalt, Betalt), overdue, reminders and the project. Filter on one field, for example {field: "Status", value: "Ikke betalt"} or {field: "ProjectReference", value: "2314"}.',
    inputShape: { ...periodShape, filter, ...pageShape },
    annotations: READ_TOOL_ANNOTATIONS,
    upstream: [read(`${P}/invoices`)],
    functions: [],
    // Sales invoices take IsNull and IsNotNull without a value.
    handler: async (client, input) => readAnswer(await client.get(`${P}/invoices`, listQuery(input, 'pagesize', { nullValue: false }))),
  }),
  t('find_overdue_invoices', 'Find Overdue Invoices', {
    description:
      'Booked sales invoices that are due and not paid in full, per customer, largest amount first, with days overdue and the latest reminder: for "who owes us money?". Drafts and credit notes are left out. Reads the invoices dated in the period (default the last two years).',
    inputShape: {
      fromDate: dateSchema.optional().describe('Earliest invoice date to read. Default two years back.'),
    },
    outputShape: overdueInvoicesShape,
    annotations: READ_TOOL_ANNOTATIONS,
    upstream: [read(`${P}/invoices`)],
    functions: [],
    handler: async (client, input) =>
      overdueInvoices(client, { fromDate: input.fromDate ?? new Date(Date.now() - 730 * 86_400_000).toISOString().slice(0, 10) }),
  }),
  t('get_invoice', 'Get Invoice', {
    description: 'One sales invoice by id, optionally with its lines.',
    inputShape: {
      invoiceId: id('invoice'),
      includeLines: z.boolean().optional().describe('Also the lines. A failed read of the lines is reported in the result.'),
    },
    annotations: READ_TOOL_ANNOTATIONS,
    upstream: [read(`${P}/invoices/{invoiceId}`), read(`${P}/invoicelines/invoiceIDs/{invoiceId}`)],
    functions: [],
    handler: async (client, input) => {
      const invoice = readAnswer(await client.get(`${P}/invoices/${seg(input.invoiceId, 'invoiceId')}`));
      if (!input.includeLines) return invoice;
      const lines = await client
        .get(`${P}/invoicelines/invoiceIDs/${seg(input.invoiceId, 'invoiceId')}`, { page: 1, pagesize: 1000 })
        .then(readAnswer, (error: unknown) => ({ error: nestedFailureText(error) }));
      return { invoice, lines };
    },
  }),
  t('list_invoice_lines', 'List Invoice Lines', {
    description: 'Sales invoice lines: of some invoices, in a period, or one line by id. Each line has item, quantity, price, discount, margin and cost codes.',
    inputShape: {
      invoiceIds: z.array(intId).min(1).max(100).optional(),
      lineId: intId.optional(),
      ...periodShape,
      ...pageShape,
    },
    annotations: READ_TOOL_ANNOTATIONS,
    upstream: [read(`${P}/invoicelines`), read(`${P}/invoicelines/{lineId}`), read(`${P}/invoicelines/invoiceIDs/{invoiceIds}`)],
    functions: [],
    handler: async (client, input) => {
      if (input.lineId !== undefined) return readAnswer(await client.get(`${P}/invoicelines/${seg(input.lineId, 'lineId')}`));
      if (input.invoiceIds) {
        return readAnswer(await client.get(`${P}/invoicelines/invoiceIDs/${seg(input.invoiceIds.join(','), 'invoiceIds')}`, listQuery(input)));
      }
      return readAnswer(await client.get(`${P}/invoicelines`, listQuery(input)));
    },
  }),

  /* ================================================================ offers */
  t('list_offers', 'List Offers', {
    description:
      'Offers (tilbud), one page at a time, optionally with E-Komplet\'s totals. Filter on one field, for example {field: "FollowUpDate", operator: "LessThan", value: "2026-12-01"} or {field: "CustomerName", operator: "Contains", value: "Jensen"}.',
    inputShape: { ...periodShape, filter: filterBasic, includeTotals: z.boolean().optional(), ...pageShape },
    annotations: READ_TOOL_ANNOTATIONS,
    upstream: [read(`${P}/offers`)],
    functions: [],
    handler: async (client, input) =>
      readAnswer(await client.get(`${P}/offers`, { ...listQuery(input), includeAggregates: input.includeTotals })),
  }),
  t('find_offers_to_follow_up', 'Find Offers To Follow Up', {
    description:
      'Open offers (not won, still active) whose follow-up date has come, or that run out within some days, earliest first: for "which offers should I call about this week?". Reads offers created in the period (default the last year).',
    inputShape: {
      fromDate: dateSchema.optional().describe('Earliest creation date to read. Default one year back.'),
      expiresWithinDays: z.number().int().min(0).max(365).optional().describe('Also offers that run out within this many days. Default 7.'),
      responsible: shortText(200).optional().describe('Part of the responsible person\'s name, to see only theirs.'),
    },
    outputShape: offersToFollowUpShape,
    annotations: READ_TOOL_ANNOTATIONS,
    upstream: [read(`${P}/offers`)],
    functions: [],
    handler: async (client, input) =>
      offersToFollowUp(client, {
        ...input,
        fromDate: input.fromDate ?? new Date(Date.now() - 365 * 86_400_000).toISOString().slice(0, 10),
      }),
  }),
  t('get_offer', 'Get Offer', {
    description: 'One offer by id, optionally with its lines and texts.',
    inputShape: {
      offerId: id('offer'),
      includeLines: z.boolean().optional().describe('Also the lines. A failed read is reported in the result.'),
    },
    annotations: READ_TOOL_ANNOTATIONS,
    upstream: [read(`${P}/offers/{offerId}`), read(`${P}/offers/lines`)],
    functions: [],
    handler: async (client, input) => {
      const offer = readAnswer(await client.get(`${P}/offers/${seg(input.offerId, 'offerId')}`));
      if (!input.includeLines) return offer;
      const lines = await client
        .get(`${P}/offers/lines`, { offerID: input.offerId, page: 1, pagesize: 1000 })
        .then(readAnswer, (error: unknown) => ({ error: nestedFailureText(error) }));
      return { offer, lines };
    },
  }),
  t('get_offer_pdf', 'Get Offer PDF', {
    description: 'The offer as the PDF E-Komplet makes of it (base64).',
    inputShape: { offerId: id('offer') },
    annotations: READ_TOOL_ANNOTATIONS,
    upstream: [read(`${P}/offers/GetPDFAsBase64ByOfferID`)],
    functions: [],
    handler: async (client, input) => readAnswer(await client.get(`${P}/offers/GetPDFAsBase64ByOfferID`, { offerID: input.offerId })),
  }),
  t('list_offer_lines', 'List Offer Lines', {
    description: 'Offer lines: of one offer, in a period, filtered on one field, or one line by id.',
    inputShape: { offerId: intId.optional(), lineId: intId.optional(), ...periodShape, filter: filterBasic, includeTotals: z.boolean().optional(), ...pageShape },
    annotations: READ_TOOL_ANNOTATIONS,
    upstream: [read(`${P}/offers/lines`), read(`${P}/offers/lines/{lineId}`)],
    functions: [],
    handler: async (client, input) =>
      input.lineId !== undefined
        ? readAnswer(await client.get(`${P}/offers/lines/${seg(input.lineId, 'lineId')}`))
        : readAnswer(
            await client.get(`${P}/offers/lines`, { ...listQuery(input), offerID: input.offerId, includeAggregates: input.includeTotals }),
          ),
  }),
  t('list_offer_states', 'List Offer States', {
    description: 'The status history of offers (sent, accepted, rejected and the like): of one offer, in a period, or filtered on one field.',
    inputShape: { offerId: intId.optional(), ...periodShape, filter: filterBasic, ...pageShape },
    annotations: READ_TOOL_ANNOTATIONS,
    upstream: [read(`${P}/offers/states`)],
    functions: [],
    handler: async (client, input) => readAnswer(await client.get(`${P}/offers/states`, { ...listQuery(input), offerID: input.offerId })),
  }),
  t('list_offer_texts', 'List Offer Texts', {
    description: 'The title, description and note of offers: of one offer, in a period, or filtered on one field.',
    inputShape: { offerId: intId.optional(), ...periodShape, filter: filterBasic, ...pageShape },
    annotations: READ_TOOL_ANNOTATIONS,
    upstream: [read(`${P}/offers/texts`)],
    functions: [],
    handler: async (client, input) => readAnswer(await client.get(`${P}/offers/texts`, { ...listQuery(input), offerID: input.offerId })),
  }),

  /* ================================================================ purchase invoices */
  t('list_purchase_invoices', 'List Purchase Invoices', {
    description:
      'Purchase invoices (købsfakturaer from wholesalers and subcontractors), one page at a time; or one by id. Filter on one field, for example {field: "Creditor", operator: "Contains", value: "El"} or {field: "Remaining", operator: "GreaterThan", value: "0"}. The supplier\'s bank details are left out.',
    inputShape: { purchaseInvoiceId: intId.optional(), ...periodShape, filter: filterBasic, ...pageShape },
    annotations: READ_TOOL_ANNOTATIONS,
    upstream: [read(`${P}/purchaseorders`), read(`${P}/purchaseorders/{purchaseInvoiceId}`)],
    functions: [],
    handler: async (client, input) =>
      withoutBankFields(
        input.purchaseInvoiceId !== undefined
          ? readAnswer(await client.get(`${P}/purchaseorders/${seg(input.purchaseInvoiceId, 'purchaseInvoiceId')}`))
          : readAnswer(await client.get(`${P}/purchaseorders`, listQuery(input))),
      ),
  }),
  t('list_purchase_invoice_lines', 'List Purchase Invoice Lines', {
    description:
      'Purchase invoice lines (the items bought, with prices and projects), one page at a time, filtered on one field, for example {field: "ProjectID", operator: "IsNull"} for lines without a project.',
    inputShape: { ...periodShape, filter: filterWithNull, ...pageShape },
    annotations: READ_TOOL_ANNOTATIONS,
    upstream: [read(`${P}/purchaseinvoicelines`)],
    functions: [],
    handler: async (client, input) => readAnswer(await client.get(`${P}/purchaseinvoicelines`, listQuery(input))),
  }),

  /* ================================================================ finance */
  t('list_accounts', 'List Accounts', {
    description: 'The chart of accounts (finanskonti) with balances on a date, optionally with sub-accounts; one account by its number (kontonummer) on a date; or one account by id (its current balance). Read only: the chart of accounts is never changed here.',
    inputShape: {
      accountId: intId.optional().describe("E-Komplet's internal id of the account, not its number. Not together with date."),
      accountNumber: z.number().int().min(0).max(2_147_483_647).optional().describe('The account number (kontonummer), for its balance on the date.'),
      date: dateSchema.optional().describe('Balances on this date.'),
      includeSubAccounts: z.boolean().optional(),
      updatedAfter: dateTimeSchema.optional(),
      ...pageShape,
    },
    annotations: READ_TOOL_ANNOTATIONS,
    upstream: [read(`${P}/financialaccounts`), read(`${P}/financialaccounts/{accountId}`)],
    functions: [],
    handler: async (client, input) => {
      if (input.accountId !== undefined && input.date !== undefined) {
        throw new Error('E-Komplet gives one account by id only with its current balance. For a balance on a date, give accountNumber with the date.');
      }
      if (input.accountNumber !== undefined) {
        const { rows, truncated } = await listAll(client, `${P}/financialaccounts`, {
          date: input.date,
          includeSubAccounts: input.includeSubAccounts === undefined ? undefined : String(input.includeSubAccounts),
        });
        const matches = rows.filter(row => String(row.accountNumber ?? row.number ?? '') === String(input.accountNumber));
        if (matches.length === 0) {
          throw new Error(truncated ? 'The account was not among the accounts read; give its id instead.' : 'No account with that number on this site.');
        }
        return { date: input.date ?? null, accounts: matches };
      }
      return input.accountId !== undefined
        ? readAnswer(await client.get(`${P}/financialaccounts/${seg(input.accountId, 'accountId')}`))
        : readAnswer(
            await client.get(`${P}/financialaccounts`, {
              page: input.page ?? 1,
              pagesize: input.pageSize ?? 100,
              date: input.date,
              includeSubAccounts: input.includeSubAccounts === undefined ? undefined : String(input.includeSubAccounts),
              updatedAfter: input.updatedAfter,
            }),
          );
    },
  }),
  t('list_ledger_entries', 'List Ledger Entries', {
    description:
      'Ledger entries (finansposteringer) in a period, one page at a time. Optionally added up to the collective account (samlekonto), and optionally with the year-end entries. Filter on one field, for example {field: "AccountNumber", value: "1010"}.',
    inputShape: {
      ...periodShape,
      filter: filterLedger,
      byCollectiveAccount: z.boolean().optional(),
      includeYearEnd: z.boolean().optional(),
      ...pageShape,
    },
    annotations: READ_TOOL_ANNOTATIONS,
    upstream: [
      read(`${P}/financialposts`),
      read(`${P}/financialposts/parentaccount`),
      read(`${P}/financialposts/endofyear`),
      read(`${P}/financialposts/parentaccount/endofyear`),
    ],
    functions: [],
    handler: async (client, input) => {
      const path = `${P}/financialposts${input.byCollectiveAccount ? '/parentaccount' : ''}${input.includeYearEnd ? '/endofyear' : ''}`;
      return readAnswer(await client.get(path, listQuery(input)));
    },
  }),
  t('list_budgets', 'List Budgets', {
    description:
      'The financial budgets (per account and period, with department, carrier and purpose), one page at a time; or one by id. fromDate and toDate filter on the start date of the budget only. E-Komplet cannot filter budgets on a field.',
    inputShape: { budgetId: intId.optional(), ...periodShape, ...pageShape },
    annotations: READ_TOOL_ANNOTATIONS,
    upstream: [read(`${P}/budgets`), read(`${P}/budgets/{budgetId}`)],
    functions: [],
    handler: async (client, input) =>
      input.budgetId !== undefined
        ? readAnswer(await client.get(`${P}/budgets/${seg(input.budgetId, 'budgetId')}`))
        : readAnswer(await client.get(`${P}/budgets`, listQuery(input))),
  }),
  t('list_subscriptions', 'List Subscriptions', {
    description: 'Subscriptions (abonnementer: service agreements invoiced on a schedule), optionally for one customer; or one by id.',
    inputShape: {
      subscriptionId: z.string().uuid().optional(),
      customerId: intId.optional(),
      search: shortText(200).optional(),
      ...pageShape,
    },
    annotations: READ_TOOL_ANNOTATIONS,
    upstream: [read(`${P}/subscriptions`), read(`${P}/subscriptions/{subscriptionId}`)],
    functions: [],
    handler: async (client, input) =>
      input.subscriptionId !== undefined
        ? readAnswer(await client.get(`${P}/subscriptions/${seg(input.subscriptionId, 'subscriptionId')}`))
        : readAnswer(
            await client.get(`${P}/subscriptions`, {
              page: input.page ?? 1,
              pagesize: input.pageSize ?? 100,
              customerID: input.customerId,
              search: input.search,
            }),
          ),
  }),

  /* ================================================================ catalog */
  t('list_catalogs', 'List Catalogs', {
    description: "The wholesalers' item catalogs on the site.",
    inputShape: { ...periodShape, ...pageShape },
    annotations: READ_TOOL_ANNOTATIONS,
    upstream: [read(`${P}/catalogs`)],
    functions: [],
    handler: async (client, input) => readAnswer(await client.get(`${P}/catalogs`, listQuery(input))),
  }),
  t('find_items', 'Find Items', {
    description: 'Find catalog items by exact EAN numbers and/or item numbers, with catalog and price.',
    inputShape: {
      eans: z.array(z.string().regex(/^\d{8,14}$/)).max(200).optional(),
      itemNumbers: z.array(shortText(100)).max(200).optional(),
    },
    annotations: READ_TOOL_ANNOTATIONS,
    upstream: [search(`${P}/items/search`)],
    functions: [],
    handler: async (client, input) => {
      if (!input.eans?.length && !input.itemNumbers?.length) throw new Error('Give at least one EAN or item number.');
      return readAnswer(await client.search(`${P}/items/search`, compact({ eans: input.eans, itemNumbers: input.itemNumbers })));
    },
  }),
  t('list_standard_lines', 'List Standard Lines', {
    description: 'The standard lines (standardvarer) of the site, or those of one project group.',
    inputShape: { projectGroupId: intId.optional() },
    annotations: READ_TOOL_ANNOTATIONS,
    upstream: [read(`${P}/standardlines`), read(`${P}/standardlines/projectgroup/{projectGroupId}`)],
    functions: [],
    handler: async (client, input) =>
      input.projectGroupId !== undefined
        ? readAnswer(await client.get(`${P}/standardlines/projectgroup/${seg(input.projectGroupId, 'projectGroupId')}`))
        : readAnswer(await client.get(`${P}/standardlines`)),
  }),

  /* ================================================================ quality */
  t('list_project_quality_forms', 'List Project Quality Forms', {
    description: "A project's quality forms (KS-skemaer) with their answers, by project id or project number; or only their metadata, one page at a time (by id or number).",
    inputShape: {
      projectId: intId.optional(),
      projectNumber: z.number().int().positive().max(2_147_483_647).optional(),
      metadataOnly: z.boolean().optional().describe('Only which forms there are.'),
      ...pageShape,
    },
    annotations: READ_TOOL_ANNOTATIONS,
    upstream: [
      read(`${P}/QA/project/{projectId}`),
      read(`${P}/QA/project/ref/{projectNumber}`),
      read(`${P}/projects/ref/{projectNumber}`),
      read(`${P}/QA/metadata/{projectId}`),
    ],
    functions: [],
    handler: async (client, input) => {
      if (input.metadataOnly) {
        if ((input.projectId === undefined) === (input.projectNumber === undefined)) throw new Error('metadataOnly needs projectId or projectNumber.');
        const { projectId, project } = await resolveProject(client, {
          projectId: input.projectId,
          projectNumber: input.projectNumber === undefined ? undefined : String(input.projectNumber),
        });
        const metadata = readAnswer(
          await client.get(`${P}/QA/metadata/${seg(projectId, 'projectId')}`, { page: input.page ?? 1, pageSize: input.pageSize ?? 100 }),
        );
        return project ? { project, metadata } : metadata;
      }
      if (input.projectId !== undefined) return readAnswer(await client.get(`${P}/QA/project/${seg(input.projectId, 'projectId')}`));
      if (input.projectNumber !== undefined) {
        return readAnswer(await client.get(`${P}/QA/project/ref/${seg(input.projectNumber, 'projectNumber')}`));
      }
      throw new Error('Give projectId or projectNumber.');
    },
  }),
  t('get_quality_form', 'Get Quality Form', {
    description: 'One quality form (KS-skema) with its answers, by its record id.',
    inputShape: { recordId: id('quality form record') },
    annotations: READ_TOOL_ANNOTATIONS,
    upstream: [read(`${P}/QA/recordid/{recordId}`)],
    functions: [],
    handler: async (client, input) => readAnswer(await client.get(`${P}/QA/recordid/${seg(input.recordId, 'recordId')}`)),
  }),
  t('get_quality_report_pdf', 'Get Quality Report PDF', {
    description: 'Quality reports as PDF (base64): one form by record id, or every form of a project by project number, for the handover.',
    inputShape: { recordId: intId.optional(), projectNumber: shortText(50).optional() },
    annotations: READ_TOOL_ANNOTATIONS,
    upstream: [read(`${P}/QA/pdf/{recordId}`), read(`${P}/QA/pdf/ref/{projectNumber}`)],
    functions: [],
    handler: async (client, input) => {
      if ((input.recordId === undefined) === (input.projectNumber === undefined)) throw new Error('Give either recordId or projectNumber.');
      return input.recordId !== undefined
        ? readAnswer(await client.get(`${P}/QA/pdf/${seg(input.recordId, 'recordId')}`))
        : readAnswer(await client.get(`${P}/QA/pdf/ref/${seg(input.projectNumber, 'projectNumber')}`));
    },
  }),

  /* ================================================================ changes: projects */
  t('create_project', 'Create Project', {
    description: `Create a project (sag): customer, type, name, description, dates, group, manager, address, contact, and optionally its first worksheets. ${CHANGE_NOTE}`,
    inputShape: {
      projectType: z.enum(['mini', 'enterprise', 'service']).describe('Mini (småsag), enterprise (entreprise) or service.'),
      customerId: id('customer'),
      projectName: shortText(300).optional(),
      projectDescription: longText(8000).optional(),
      reference: shortText(50).optional().describe('Project number; leave out to let E-Komplet number it.'),
      projectGroupId: intId.optional(),
      managerId: guidSchema.optional().describe('The responsible user (sagsansvarlig).'),
      teamLeaderId: guidSchema.optional(),
      sellerId: intId.optional(),
      priceGroupId: intId.optional(),
      profitGroupId: intId.optional(),
      departmentId: intId.optional(),
      carrierId: intId.optional(),
      purposeId: intId.optional(),
      startDate: dateSchema.optional(),
      endDate: dateSchema.optional(),
      note: longText(4000).optional(),
      requisitionNumber: shortText(100).optional(),
      contactPerson: contactSchema.optional(),
      address: addressSchema.optional(),
      worksheets: z
        .array(
          z.strictObject({
            employeeId: intId.optional(),
            description: longText(4000).optional(),
            startDate: dateSchema.optional(),
            start: dateTimeSchema.optional(),
            end: dateTimeSchema.optional(),
          }),
        )
        .max(50)
        .optional(),
    },
    annotations: CREATE_TOOL_ANNOTATIONS,
    upstream: [write('POST', `${P}/projects`)],
    // Creating a project is none of the business functions (src/functions.ts).
    functions: [],
    handler: async (client, input) =>
      writeAnswer(
        await client.post(`${P}/projects`, [
          compact({
            projectType: input.projectType,
            customerID: input.customerId,
            projectName: input.projectName,
            projectDescription: input.projectDescription,
            reference: input.reference,
            projectGroupID: input.projectGroupId,
            managerID: input.managerId,
            teamLeaderID: input.teamLeaderId,
            sellerID: input.sellerId,
            priceGroupID: input.priceGroupId,
            profitGroupID: input.profitGroupId,
            dimensionDepartmentID: input.departmentId,
            dimensionCarrierID: input.carrierId,
            dimensionPurposeID: input.purposeId,
            startDate: dateTime(input.startDate),
            endDate: dateTime(input.endDate),
            note: input.note,
            requisitionNumber: input.requisitionNumber,
            contactPerson: input.contactPerson,
            address: input.address,
            projectWorksheets: input.worksheets?.map(sheet =>
              compact({
                fitterID: sheet.employeeId,
                description: sheet.description,
                startDate: dateTime(sheet.startDate),
                calendarEvent: sheet.start && sheet.end ? { start: dateTime(sheet.start), end: dateTime(sheet.end) } : undefined,
              }),
            ),
          }),
        ]),
      ),
  }),
  t('update_project', 'Update Project', {
    description: `Change fields on a project; only the fields given change. ${CHANGE_NOTE}`,
    inputShape: {
      projectId: id('project'),
      projectName: shortText(300).optional(),
      note: longText(4000).optional(),
      startDate: dateSchema.optional(),
      endDate: dateSchema.optional(),
      requisitionNumber: z.string().max(100).optional(),
      projectGroupId: intId.optional(),
      managerId: guidSchema.optional(),
      teamLeaderId: guidSchema.optional(),
      sellerId: intId.optional(),
      departmentId: intId.optional(),
      carrierId: intId.optional(),
      purposeId: intId.optional(),
    },
    annotations: WRITE_TOOL_ANNOTATIONS,
    upstream: [write('PATCH', `${P}/projects/{projectId}`)],
    // Changing a project is none of the business functions (src/functions.ts).
    functions: [],
    handler: async (client, input) => {
      const patch = compact({
        projectName: input.projectName,
        note: input.note,
        startDate: dateTime(input.startDate),
        endDate: dateTime(input.endDate),
        requisitionNumber: input.requisitionNumber,
        projectGroupID: input.projectGroupId,
        managerID: input.managerId,
        teamLeaderID: input.teamLeaderId,
        sellerID: input.sellerId,
        dimensionDepartmentID: input.departmentId,
        dimensionCarrierID: input.carrierId,
        dimensionPurposeID: input.purposeId,
      });
      if (Object.keys(patch).length === 0) throw new Error('Give at least one field to change.');
      return writeAnswer(await client.patch(`${P}/projects/${seg(input.projectId, 'projectId')}`, patch));
    },
  }),
  t('update_project_description', 'Update Project Description', {
    description: `Replace a project's description. ${CHANGE_NOTE}`,
    inputShape: { projectId: id('project'), description: longText(8000) },
    annotations: WRITE_TOOL_ANNOTATIONS,
    upstream: [write('PATCH', `${P}/projects/{projectId}/description`)],
    // Changing a description is none of the business functions (src/functions.ts).
    functions: [],
    handler: async (client, input) =>
      writeAnswer(
        await client.patch(`${P}/projects/${seg(input.projectId, 'projectId')}/description`, {
          id: input.projectId,
          description: input.description,
        }),
      ),
  }),
  t('add_project_items', 'Add Project Items', {
    description: `Add item lines (materials) to a project, by project id or project number, optionally tied to a purchase invoice. ${CHANGE_NOTE}`,
    inputShape: {
      ...projectIdOrNumber,
      purchaseInvoiceId: intId.optional(),
      items: z.array(projectItemRow).min(1).max(200),
    },
    annotations: CREATE_TOOL_ANNOTATIONS,
    upstream: [read(`${P}/projects/ref/{projectNumber}`), write('POST', `${P}/projects/{projectId}/items`)],
    // Adding materials to a project is none of the business functions (src/functions.ts).
    functions: [],
    handler: async (client, input) => {
      const { projectId, project } = await resolveProject(client, input);
      const answer = writeAnswer(
        await client.post(`${P}/projects/${seg(projectId, 'projectId')}/items`, {
          projectID: projectId,
          purchaseOrderID: input.purchaseInvoiceId,
          items: input.items.map(item =>
            compact({ description: item.description, itemNumber: item.itemNumber, amount: item.quantity, price: item.price, unitID: item.unitId }),
          ),
        }),
      );
      return project ? { project, answer } : answer;
    },
  }),
  t('upload_project_document', 'Upload Project Document', {
    description: `Attach a file to a project's documentation, by project id or project number, as base64, at most ${FILE_LIMIT_BYTES / 1024 / 1024} MB: a photo (jpg, png, heic and the like), a PDF, an office document, a text file or a drawing (dwg, dxf). ${CHANGE_NOTE}`,
    inputShape: {
      ...projectIdOrNumber,
      fileName: z.string().trim().min(1).max(200).regex(/\.[A-Za-z0-9]{1,8}$/).describe('A plain file name with its extension, for example photo.jpg; no folder.'),
      mimeType: z.string().regex(/^[a-z]+\/[A-Za-z0-9.+-]{1,100}$/).describe('For example image/jpeg or application/pdf.'),
      fileBase64: z.string().min(4).max(Math.ceil((FILE_LIMIT_BYTES * 4) / 3) + 4).regex(/^[A-Za-z0-9+/]+={0,2}$/),
      description: longText(1000).optional(),
    },
    annotations: CREATE_TOOL_ANNOTATIONS,
    upstream: [read(`${P}/projects/ref/{projectNumber}`), write('POST', `${P}/projects/upload`)],
    // Attaching a document is none of the business functions (src/functions.ts).
    functions: [],
    handler: async (client, input) => {
      const problem = uploadProblem(input.fileName, input.mimeType);
      if (problem) throw new BatchRowNotSentError(`Not sent: ${problem}`);
      const { projectId, project } = await resolveProject(client, input);
      const answer = writeAnswer(
        await client.post(
          `${P}/projects/upload`,
          [{ fileData: input.fileBase64, fileName: input.fileName, description: input.description, mimeType: input.mimeType }],
          { projectId },
        ),
      );
      return project ? { project, answer } : answer;
    },
  }),
  t('add_project_budget', 'Add Project Budget', {
    description: `Add budget to a project: cost (materials and two of hour rate, total hours and piece work; E-Komplet works out the third), sales (materials, salary, miscellaneous), and miscellaneous or supplier budget lines. ${CHANGE_NOTE}`,
    inputShape: {
      projectId: id('project'),
      cost: z
        .strictObject({
          materials: money.optional(),
          hourRate: money.optional(),
          totalHours: z.number().min(0).max(1e7).optional(),
          pieceWork: money.optional(),
          additionalZones: money.optional(),
          socialFeesPercent: z.number().min(0).max(1000).optional(),
          projectPosts: money.optional(),
        })
        .optional(),
      sales: z.strictObject({ materials: money.optional(), salaryTotal: money.optional(), miscellaneous: money.optional() }).optional(),
      miscellaneous: z
        .array(z.strictObject({ description: shortText(300), budget: money, supplierId: intId.optional(), note: longText(1000).optional() }))
        .max(100)
        .optional(),
      suppliers: z
        .array(z.strictObject({ description: shortText(300), budget: money, supplierId: intId, note: longText(1000).optional() }))
        .max(100)
        .optional(),
    },
    annotations: CREATE_TOOL_ANNOTATIONS,
    upstream: [write('POST', `${P}/projects/budgets`)],
    // Budgeting is none of the business functions (src/functions.ts).
    functions: [],
    handler: async (client, input) =>
      writeAnswer(
        await client.post(`${P}/projects/budgets`, [
          compact({
            projectID: input.projectId,
            budgetCost: input.cost
              ? compact({
                  materials: input.cost.materials,
                  hourlyRate: input.cost.hourRate,
                  totalFitterHours: input.cost.totalHours,
                  pieceWork: input.cost.pieceWork,
                  additionalZones: input.cost.additionalZones,
                  socialFeesPercent: input.cost.socialFeesPercent,
                  projectPosts: input.cost.projectPosts,
                })
              : undefined,
            budgetSalesRequest: input.sales ? compact({ ...input.sales }) : undefined,
            budgetMisc: input.miscellaneous?.map(line => compact({ description: line.description, budget: line.budget, creditorID: line.supplierId, note: line.note })),
            budgetCreditor: input.suppliers?.map(line => compact({ description: line.description, budget: line.budget, creditorID: line.supplierId, note: line.note })),
          }),
        ]),
      ),
  }),
  t('update_project_budget', 'Update Project Budget', {
    description: `Change a project's budget totals. The budget is read just before, and only the fields given change; the rest stay as they are. ${CHANGE_NOTE}`,
    inputShape: {
      projectId: id('project'),
      materialCosts: money.optional(),
      hourRate: money.optional(),
      totalHours: z.number().min(0).max(1e7).optional(),
      pieceWork: money.optional(),
      totalAddZones: money.optional(),
      socialFeesPercent: z.number().min(0).max(1000).optional(),
      salesMaterials: money.optional(),
      salesSalaryTotal: money.optional(),
      salesMiscellaneous: money.optional(),
      underProjectsTotal: money.optional(),
      projectPosts: money.optional(),
      currencyId: z.string().regex(/^[A-Z]{3}$/).optional(),
      currencyRate: z.number().positive().max(1e6).optional(),
      note: longText(1000).optional(),
    },
    annotations: WRITE_TOOL_ANNOTATIONS,
    upstream: [read(`${P}/projects/budgets/{projectId}`), write('PUT', `${P}/projects/budgets`)],
    // Budgeting is none of the business functions (src/functions.ts).
    functions: [],
    handler: async (client, input) => {
      const current = await currentProjectBudget(client, input.projectId);
      return writeAnswer(
        await client.put(`${P}/projects/budgets`, {
          ...current,
          ...compact({
            projectID: input.projectId,
            currencyID: input.currencyId,
            materialCosts: input.materialCosts,
            hourlyRate: input.hourRate,
            totalFitterHours: input.totalHours,
            pieceWork: input.pieceWork,
            totalAddZones: input.totalAddZones,
            socialFeesPercent: input.socialFeesPercent,
            salesMaterials: input.salesMaterials,
            salesSalaryTotal: input.salesSalaryTotal,
            salesMiscellaneous: input.salesMiscellaneous,
            underProjectsTotal: input.underProjectsTotal,
            currencyRate: input.currencyRate,
            projectPosts: input.projectPosts,
            note: input.note,
          }),
        }),
      );
    },
  }),

  /* ================================================================ changes: worksheets */
  t('create_worksheets', 'Create Worksheets', {
    description: `Create up to 100 worksheets (jobs) on projects, by project id or project number, optionally each with a calendar event. Every row is checked before anything is sent; the answer has one outcome per row. A row E-Komplet reports as created with an error is unknown: the worksheet exists, so do not send it again. ${CHANGE_NOTE}`,
    inputShape: { items: batchItems(worksheetRow, 100) },
    outputShape: batchOutputShape(),
    annotations: CREATE_TOOL_ANNOTATIONS,
    upstream: [read(`${P}/projects/ref/{projectNumber}`), write('POST', `${P}/worksheets`)],
    batch: { maxItems: 100, itemLogFields: ['projectId', 'projectNumber', 'employeeId', 'startDate'] },
    // Planning work is none of the business functions (src/functions.ts).
    functions: [],
    handler: async (client, input) => {
      const seen = new Map<string, Promise<ProjectRef>>();
      return sendRows(
        input.items,
        async (row: WorksheetRow) => {
          const { projectId, project } = await resolveProject(client, row, seen);
          const answer = await client.post(`${P}/worksheets`, [worksheetBody(row, projectId)], {
            createCalenderEvent: row.calendarEvent ? true : undefined,
          });
          return project ? new WithProject(project, answer) : answer;
        },
        oneProject,
      );
    },
  }),
  t('update_worksheets', 'Update Worksheets', {
    description: `Change up to 100 worksheets: employee, date, status (not started, in progress, partially completed), description, address, contact or cost code. Each worksheet is read just before, and only the fields given change: its start date and status are sent as they are unless new ones are given. A worksheet that is completed, closed or exported is not changed here. ${CHANGE_NOTE}`,
    inputShape: { items: batchItems(worksheetUpdateRow, 100) },
    outputShape: batchOutputShape(),
    annotations: WRITE_TOOL_ANNOTATIONS,
    upstream: [read(`${P}/worksheets/{worksheetId}`), write('PATCH', `${P}/worksheets`)],
    batch: { maxItems: 100, itemLogFields: ['worksheetId', 'employeeId', 'startDate', 'status'] },
    // Planning work is none of the business functions (src/functions.ts).
    functions: [],
    handler: async (client, input) =>
      sendRows(
        input.items,
        async (row: WorksheetUpdateRow) => {
          const current = await currentWorksheet(client, row.worksheetId);
          return client.patch(`${P}/worksheets`, [worksheetUpdateBody(row, current)]);
        },
        uniqueBy(input.items, row => row.worksheetId, 'worksheet'),
      ),
  }),
  t('set_worksheet_statuses', 'Set Worksheet Statuses', {
    description: `Set secondary statuses (yes/no marks) on worksheets. The status value id comes from ekomplet_get_worksheet with includeStatuses. ${CHANGE_NOTE}`,
    inputShape: {
      items: batchItems(
        z.strictObject({
          statusValueId: intId.describe('The status value on the worksheet.'),
          templateId: intId.describe('Its template, from ekomplet_list_setup worksheet_status_templates.'),
          value: z.boolean(),
        }),
        200,
      ),
    },
    outputShape: batchOutputShape(),
    annotations: WRITE_TOOL_ANNOTATIONS,
    upstream: [write('PATCH', `${P}/worksheets/secondarystatuses`)],
    batch: { maxItems: 200, itemLogFields: ['statusValueId', 'templateId', 'value'] },
    // Marking a status is none of the business functions (src/functions.ts).
    functions: [],
    handler: async (client, input) =>
      sendRows(
        input.items,
        row => client.patch(`${P}/worksheets/secondarystatuses`, [{ id: row.statusValueId, templateID: row.templateId, value: row.value }]),
        uniqueBy(input.items, row => row.statusValueId, 'status value'),
      ),
  }),

  /* ================================================================ changes: hours */
  t('register_hours', 'Register Hours', {
    description: `Register up to 200 hour registrations for employees on projects, by project id or project number, for example a week of hours. Every row is checked before anything is sent; the answer has one outcome per row: repeat only rows that failed. ${CHANGE_NOTE}`,
    inputShape: { items: batchItems(hourRow, 200) },
    outputShape: batchOutputShape(),
    annotations: CREATE_TOOL_ANNOTATIONS,
    upstream: [read(`${P}/projects/ref/{projectNumber}`), write('POST', `${P}/fitterhours`)],
    batch: { maxItems: 200, itemLogFields: ['employeeId', 'projectId', 'projectNumber', 'date', 'hours'] },
    // Registering hours is none of the business functions (src/functions.ts); payroll is run in E-Komplet.
    functions: [],
    handler: async (client, input) => {
      const seen = new Map<string, Promise<ProjectRef>>();
      return sendRows(
        input.items,
        async (row: HourRow) => {
          const { projectId, project } = await resolveProject(client, row, seen);
          const answer = await client.post(`${P}/fitterhours`, [hourBody({ ...row, projectId })]);
          return project ? new WithProject(project, answer) : answer;
        },
        oneProject,
      );
    },
  }),
  t('update_hours', 'Update Hours', {
    description: `Correct up to 200 existing hour registrations by id. Each is read just before, and only the fields given change; the rest stay as they are. ${CHANGE_NOTE}`,
    inputShape: { items: batchItems(z.strictObject({ hourId: id('hour registration'), ...hourRow.partial().shape }), 200) },
    outputShape: batchOutputShape(),
    annotations: WRITE_TOOL_ANNOTATIONS,
    upstream: [search(`${P}/fitterhours/query`), read(`${P}/projects/ref/{projectNumber}`), write('POST', `${P}/fitterhours`)],
    batch: { maxItems: 200, itemLogFields: ['hourId', 'employeeId', 'projectId', 'projectNumber', 'date', 'hours'] },
    // Correcting hours is none of the business functions (src/functions.ts).
    functions: [],
    handler: async (client, input) => {
      const seen = new Map<string, Promise<ProjectRef>>();
      return sendRows(
        input.items,
        async row => {
          const { hourId, projectNumber, ...change } = row;
          const current = await currentHour(client, hourId);
          const moved = change.projectId !== undefined || projectNumber !== undefined ? await resolveProject(client, { projectId: change.projectId, projectNumber }, seen) : undefined;
          const answer = await client.post(`${P}/fitterhours`, [mergedHourBody(current, { ...change, projectId: moved?.projectId }, hourId)]);
          return moved?.project ? new WithProject(moved.project, answer) : answer;
        },
        uniqueBy(input.items, row => row.hourId, 'hour registration'),
      );
    },
  }),
  t('register_my_hours', 'Register My Hours', {
    description: `Register the person's own hours on projects (up to 50 rows), by project id or the project number people use, as their own employee in E-Komplet, found by their email. With a project number, the answer names the project's number and name. ${CHANGE_NOTE}`,
    inputShape: { items: batchItems(myHourRow, 50) },
    outputShape: batchOutputShape(),
    annotations: CREATE_TOOL_ANNOTATIONS,
    upstream: [read(`${P}/fitters`), read(`${P}/projects/ref/{projectNumber}`), write('POST', `${P}/fitterhours`)],
    batch: { maxItems: 50, itemLogFields: ['projectId', 'projectNumber', 'date', 'hours'] },
    // Registering one's own hours is none of the business functions (src/functions.ts).
    functions: [],
    handler: async (client, input) => {
      const employeeId = await myFitterId(client);
      const seen = new Map<string, Promise<ProjectRef>>();
      return sendRows(
        input.items,
        async row => {
          const { projectId, project } = await resolveProject(client, row, seen);
          const answer = await client.post(`${P}/fitterhours`, [hourBody({ ...row, employeeId, projectId })]);
          return project ? new WithProject(project, answer) : answer;
        },
        oneProject,
      );
    },
  }),
  t('update_my_hours', 'Update My Hours', {
    description: `Correct the person's own hour registrations (up to 50) by id, from ekomplet_list_my_hours: hours, day, project, note or cost code. Each is read just before; one that is not the person's own, or is approved already, is not changed. ${CHANGE_NOTE}`,
    inputShape: {
      items: batchItems(
        z.strictObject({
          hourId: id('hour registration'),
          projectId: id('project').optional(),
          projectNumber: projectNumberSchema.optional(),
          date: dateSchema.optional(),
          hours: z.number().finite().min(0).max(24).optional().describe('The new number of hours; 0 empties the registration.'),
          note: longText(1000).optional(),
          projectCostCodeId: intId.optional(),
        }),
        50,
      ),
    },
    outputShape: batchOutputShape(),
    annotations: WRITE_TOOL_ANNOTATIONS,
    upstream: [read(`${P}/fitters`), search(`${P}/fitterhours/query`), read(`${P}/projects/ref/{projectNumber}`), write('POST', `${P}/fitterhours`)],
    batch: { maxItems: 50, itemLogFields: ['hourId', 'projectId', 'projectNumber', 'date', 'hours'] },
    // Correcting one's own hours is none of the business functions (src/functions.ts).
    functions: [],
    handler: async (client, input) => {
      const employeeId = await myFitterId(client);
      const seen = new Map<string, Promise<ProjectRef>>();
      return sendRows(
        input.items,
        async row => {
          const { hourId, projectNumber, ...change } = row;
          const current = await currentHour(client, hourId);
          if (num(current.fitterID) !== employeeId) throw new BatchRowNotSentError('Not sent: that hour registration is not your own.');
          if (text(current.approvedDate) !== null) throw new BatchRowNotSentError('Not sent: the registration is approved; ask the office to correct it.');
          const moved = change.projectId !== undefined || projectNumber !== undefined ? await resolveProject(client, { projectId: change.projectId, projectNumber }, seen) : undefined;
          const answer = await client.post(`${P}/fitterhours`, [mergedHourBody(current, { ...change, projectId: moved?.projectId, employeeId }, hourId)]);
          return moved?.project ? new WithProject(moved.project, answer) : answer;
        },
        uniqueBy(input.items, row => row.hourId, 'hour registration'),
      );
    },
  }),

  /* ================================================================ changes: employees */
  t('create_employee', 'Create Employee', {
    description: `Create an employee (montør or other) with number, name, start date and contact details. Pay details and user rights are not set here. ${CHANGE_NOTE}`,
    inputShape: {
      employeeNumber: shortText(50),
      name: shortText(200),
      startDate: dateSchema,
      endDate: dateSchema.optional(),
      email: z.string().trim().max(254).optional(),
      phone: shortText(50).optional(),
      jobPosition: shortText(200).optional(),
      note: longText(2000).optional(),
      isPlannable: z.boolean().optional().describe('Shown in planning.'),
      isSalesPerson: z.boolean().optional(),
      isShownInHourSummaries: z.boolean().optional(),
      costCodeId: intId.optional(),
      sumCostCodeId: intId.optional(),
    },
    annotations: CREATE_TOOL_ANNOTATIONS,
    upstream: [write('POST', `${P}/fitters/create`)],
    // An employee record is not a user and carries no pay here: none of the business functions (src/functions.ts).
    functions: [],
    handler: async (client, input) => writeAnswer(await client.post(`${P}/fitters/create`, employeeBody(input))),
  }),
  t('update_employee', 'Update Employee', {
    description: `Change an employee's number, name, dates, contact details, position or planning marks. The employee is read just before, and only the fields given change; the rest, pay details, user link and working hours included, are sent back as they are. Pay details and user rights are not changed here. ${CHANGE_NOTE}`,
    inputShape: {
      employeeId: id('employee'),
      employeeNumber: shortText(50).optional(),
      name: shortText(200).optional(),
      startDate: dateSchema.optional(),
      endDate: dateSchema.optional(),
      email: z.string().trim().max(254).optional(),
      phone: shortText(50).optional(),
      jobPosition: shortText(200).optional(),
      note: longText(2000).optional(),
      isPlannable: z.boolean().optional(),
      isSalesPerson: z.boolean().optional(),
      isShownInHourSummaries: z.boolean().optional(),
      costCodeId: intId.optional(),
      sumCostCodeId: intId.optional(),
    },
    annotations: WRITE_TOOL_ANNOTATIONS,
    upstream: [read(`${P}/fitters/{employeeId}`), write('POST', `${P}/fitters/update`)],
    // No pay and no rights: none of the business functions (src/functions.ts).
    functions: [],
    handler: async (client, input) => {
      // E-Komplet's update takes the whole employee: the pay, user and planning fields this tool does not change are
      // read just before and sent back as they are, so they are never cleared.
      const current = rowsOf(readAnswer(await client.get(`${P}/fitters/${seg(input.employeeId, 'employeeId')}`))).find(
        row => row.id === input.employeeId,
      );
      if (!current) throw new Error('No employee with that id on this E-Komplet site; nothing was changed.');
      const employeeNumber = input.employeeNumber ?? text(current.employeeNumber);
      const name = input.name ?? text(current.name);
      const startDate = input.startDate ?? text(current.startDate)?.slice(0, 10);
      if (!employeeNumber || !name || !startDate) {
        throw new BatchRowNotSentError('Not sent: E-Komplet gave no employee number, name or start date for the employee; give them in the call.');
      }
      // Working hours (defaultWorkHours) are left out: E-Komplet keeps them when the field is not sent.
      const kept = compact({
        salaryID: current.salaryID,
        salaryPeriodTypeID: current.salaryPeriodTypeID,
        isIncludedInSalaryExport: current.isIncludedInSalaryExport,
        userID: current.userID,
        sortingKey: current.sortingKey,
        locationIDs: Array.isArray(current.locations)
          ? current.locations.map(location => asObject(location).id).filter(value => typeof value === 'string')
          : undefined,
        isSubscribedToHourRegistrationEmails: current.isSubscribedToHourRegistrationEmails,
        isHistoryIncludedInHourRegistrationEmails: current.isHistoryIncludedInHourRegistrationEmails,
        isPlannable: current.isPlannable,
        isSalesPerson: current.isSalesPerson,
        isShownInHourSummaries: current.isShownInHourSummaries,
        email: current.email,
        phone: current.phone,
        jobPosition: current.jobPosition,
        note: current.note,
        endDate: current.endDate,
        costCodeID: asObject(current.costCode).id,
        sumCostCodeID: asObject(current.sumCostCode).id,
      });
      return writeAnswer(
        await client.post(`${P}/fitters/update`, { ...kept, ...employeeBody({ ...input, employeeNumber, name, startDate }), id: input.employeeId }),
      );
    },
  }),

  /* ================================================================ changes: customers, suppliers, contacts */
  t('create_customer', 'Create Customer', {
    description: `Create a customer (debitor) with name, CVR, EAN, contact details, payment terms and address. ${CHANGE_NOTE}`,
    inputShape: {
      name: shortText(300),
      customerNumber: z.number().int().positive().max(9_999_999_999).optional().describe('Leave out to let E-Komplet number it.'),
      cvr: z.string().regex(/^\d{8}$/).optional(),
      ean: z.string().regex(/^\d{13}$/).optional(),
      email: z.string().trim().max(254).optional(),
      phone: shortText(50).optional(),
      searchName: shortText(200).optional(),
      description: longText(2000).optional(),
      paymentTermId: intId.optional(),
      priceGroupId: intId.optional(),
      vatZoneId: intId.optional().describe('1 is domestic (the default).'),
      currencyCode: z.string().regex(/^[A-Z]{3}$/).optional(),
      projectType: z.enum(['mini', 'enterprise', 'service']).optional(),
      projectManagerId: guidSchema.optional(),
      attachOioubl: z.boolean().optional(),
      usesHourSpecification: z.boolean().optional(),
      address: addressSchema.optional(),
    },
    annotations: CREATE_TOOL_ANNOTATIONS,
    upstream: [write('POST', `${P}/debtors`)],
    // Creating a customer is none of the business functions (src/functions.ts).
    functions: [],
    handler: async (client, input) =>
      writeAnswer(
        await client.post(`${P}/debtors`, [
          compact({
            name: input.name,
            reference: input.customerNumber,
            cvr: input.cvr,
            ean: input.ean,
            email: input.email,
            phone: input.phone,
            searchName: input.searchName,
            description: input.description,
            paymentTermID: input.paymentTermId,
            priceGroupId: input.priceGroupId,
            customerVatZoneId: input.vatZoneId,
            currencyCode: input.currencyCode,
            projectType: input.projectType,
            projectManagerId: input.projectManagerId,
            attachOIOUBL: input.attachOioubl,
            usesHourSpecification: input.usesHourSpecification,
            associationAddress: input.address,
          }),
        ]),
      ),
  }),
  t('create_supplier', 'Create Supplier', {
    description: `Create a supplier (kreditor): name, CVR, contact details, payment terms, address, and whether it is a subcontractor. Bank details are never set here: they are entered in E-Komplet by someone who may. ${CHANGE_NOTE}`,
    inputShape: {
      name: shortText(300),
      shortName: shortText(50).optional(),
      supplierNumber: shortText(50).optional(),
      cvr: z.string().regex(/^\d{8}$/).optional(),
      ean: z.string().regex(/^\d{13}$/).optional(),
      email: z.string().trim().max(254).optional(),
      phone: shortText(50).optional(),
      description: longText(2000).optional(),
      paymentTermId: intId.optional(),
      currencyId: z.string().regex(/^[A-Z]{3}$/).optional(),
      isSubcontractor: z.boolean().optional(),
      costCodeId: intId.optional(),
      sumCostCodeId: intId.optional(),
      address: addressSchema.optional(),
      contact: z.strictObject({ name: shortText(200).optional(), phone: shortText(50).optional(), email: z.string().trim().max(254).optional() }).optional(),
    },
    annotations: CREATE_TOOL_ANNOTATIONS,
    upstream: [write('POST', `${P}/creditors`)],
    functions: ['supplier.create'],
    handler: async (client, input) =>
      writeAnswer(
        await client.post(`${P}/creditors`, [
          // No bank fields (iban, swiftbic, bankNumber, accountNumber, flNumber, bankAgreementID, paymentTypeID): who
          // money goes to is never chosen here.
          compact({
            name: input.name,
            shortName: input.shortName,
            wholesalerNumber: input.supplierNumber,
            cvr: input.cvr,
            ean: input.ean,
            email: input.email,
            phone: input.phone,
            description: input.description,
            paymentTermID: input.paymentTermId,
            currencyID: input.currencyId,
            isSubcontractor: input.isSubcontractor,
            costCodeID: input.costCodeId,
            sumCostCodeID: input.sumCostCodeId,
            associationAddress: input.address,
            associationPerson: input.contact,
          }),
        ]),
      ),
  }),
  t('save_contact', 'Save Contact', {
    description: `Create a contact person on a customer or a supplier, or change one by id. A change reads the contact just before and keeps the name, phone and email it does not give; E-Komplet does not give a contact's role, EAN or address in its answer, so give those again when they should stay. ${CHANGE_NOTE}`,
    inputShape: {
      contactId: intId.optional().describe('Change this contact; leave out to create one.'),
      customerId: intId.optional().describe('Create on this customer.'),
      supplierId: intId.optional().describe('Create on this supplier.'),
      name: shortText(200).optional(),
      phone: shortText(50).optional(),
      email: z.string().trim().max(254).optional(),
      description: longText(1000).optional().describe('Role or note, for example "site manager".'),
      ean: z.string().regex(/^\d{13}$/).optional(),
      addressId: intId.optional(),
    },
    annotations: WRITE_TOOL_ANNOTATIONS,
    upstream: [read(`${P}/associatedpeople/{contactId}`), write('POST', `${P}/associatedpeople`)],
    // A contact person is none of the business functions (src/functions.ts).
    functions: [],
    handler: async (client, input) => {
      if (input.contactId === undefined && (input.customerId === undefined) === (input.supplierId === undefined)) {
        throw new Error('To create a contact, give either customerId or supplierId.');
      }
      // A change: the contact as E-Komplet has it now, so a field the call does not give is not cleared.
      const current =
        input.contactId === undefined
          ? undefined
          : rowsOf(readAnswer(await client.get(`${P}/associatedpeople/${seg(input.contactId, 'contactId')}`))).find(row => num(row.id) === input.contactId);
      if (input.contactId !== undefined && !current) throw new BatchRowNotSentError('Not sent: E-Komplet has no contact person with that id on this site.');
      return writeAnswer(
        await client.post(
          `${P}/associatedpeople`,
          compact({
            id: input.contactId,
            customerID: input.customerId,
            wholesalerID: input.supplierId,
            name: input.name ?? (current ? text(current.name) ?? undefined : undefined),
            phone: input.phone ?? (current ? text(current.phone) ?? undefined : undefined),
            email: input.email ?? (current ? text(current.email) ?? undefined : undefined),
            description: input.description,
            ean: input.ean,
            associatedAddressID: input.addressId,
          }),
        ),
      );
    },
  }),

  /* ================================================================ changes: sales invoices */
  t('create_project_invoice', 'Create Project Invoice', {
    description: `Create a draft sales invoice (fakturagrundlag) for a project by its project number, from what is ready to invoice. The invoice is made by the key's user. It is not sent or booked here. If the answer has a warning, the invoice exists: do not create it again. When E-Komplet reports an error, the project's draft invoices are read and given in the answer, because E-Komplet may have made the invoice all the same. ${CHANGE_NOTE}`,
    inputShape: { projectNumber: shortText(50).describe('The project number; it must match exactly one project.') },
    annotations: CREATE_TOOL_ANNOTATIONS,
    upstream: [write('POST', `${P}/invoices/project`), read(`${P}/invoices`)],
    functions: ['invoice.issue'],
    handler: async (client, input) => {
      const raw = await client.post(`${P}/invoices/project`, { reference: input.projectNumber });
      try {
        return writeAnswer(raw);
      } catch (error) {
        // E-Komplet: when the creator cannot be set, or the invoice cannot be read after it was made, the answer is an
        // error, yet "the invoice exists and must not be created again". So the project's drafts are read and shown.
        if (!(error instanceof EkompletUnknownOutcomeError)) throw error;
        const drafts = await projectDrafts(client, input.projectNumber).catch(() => undefined);
        if (!drafts || drafts.length === 0) throw error;
        return { warning: PROJECT_INVOICE_UNCERTAIN_TEXT, draftInvoices: drafts };
      }
    },
  }),
  t('update_invoice_texts', 'Update Invoice Texts', {
    description: `Change the texts on a draft sales invoice (fakturagrundlag): work description, project description, billing note and work notes. Only the fields given change. The invoice is read first; a booked or sent invoice is not changed. ${CHANGE_NOTE}`,
    inputShape: {
      invoiceId: id('invoice'),
      workDescription: longText(8000).optional(),
      projectDescription: longText(8000).optional(),
      billingNote: longText(4000).optional(),
      workNotes: longText(8000).optional(),
    },
    annotations: WRITE_TOOL_ANNOTATIONS,
    upstream: [read(`${P}/invoices/{invoiceId}`), write('PATCH', `${P}/invoices/{invoiceId}/descriptions`)],
    // Changing texts is none of the business functions (src/functions.ts).
    functions: [],
    handler: async (client, input) => {
      const { invoiceId, ...texts } = input;
      const patch = compact(texts);
      if (Object.keys(patch).length === 0) throw new Error('Give at least one text to change.');
      await assertDraftInvoice(client, invoiceId);
      return writeAnswer(await client.patch(`${P}/invoices/${seg(invoiceId, 'invoiceId')}/descriptions`, patch));
    },
  }),
  t('set_invoice_requisition_number', 'Set Invoice Requisition Number', {
    description: `Set or clear the requisition number (rekvisitionsnummer) on a draft invoice; E-Komplet changes it only on a draft. ${CHANGE_NOTE}`,
    inputShape: { invoiceId: id('invoice'), requisitionNumber: z.string().max(100).describe('Empty to clear it.') },
    annotations: WRITE_TOOL_ANNOTATIONS,
    upstream: [read(`${P}/invoices/{invoiceId}`), write('PATCH', `${P}/invoices/{invoiceId}/requisitionnumber`)],
    // Changing a reference is none of the business functions (src/functions.ts).
    functions: [],
    handler: async (client, input) => {
      await assertDraftInvoice(client, input.invoiceId);
      return writeAnswer(
        await client.patch(`${P}/invoices/${seg(input.invoiceId, 'invoiceId')}/requisitionnumber`, {
          requisitionNumber: input.requisitionNumber === '' ? null : input.requisitionNumber,
        }),
      );
    },
  }),
  t('add_invoice_lines', 'Add Invoice Lines', {
    description: `Add up to 200 lines to draft invoices (fakturagrundlag). Each invoice is read first, and a row for an invoice that is not a draft is not sent. ${CHANGE_NOTE}`,
    inputShape: { items: batchItems(invoiceLineRow, 200) },
    outputShape: batchOutputShape(),
    annotations: CREATE_TOOL_ANNOTATIONS,
    upstream: [read(`${P}/invoices/{invoiceId}`), write('POST', `${P}/invoicelines`)],
    batch: { maxItems: 200, itemLogFields: ['invoiceId', 'quantity', 'salesPrice'] },
    // Lines on a draft are none of the business functions; the draft is issued in E-Komplet (src/functions.ts).
    functions: [],
    handler: async (client, input) =>
      sendRows(input.items, async (row: InvoiceLineRow) => {
        await assertDraftInvoice(client, row.invoiceId);
        return client.post(`${P}/invoicelines`, [invoiceLineBody(row)]);
      }),
  }),
  t('update_invoice_lines', 'Update Invoice Lines', {
    description: `Change up to 200 lines of draft invoices (fakturagrundlag). Each line and its invoice are read just before; a line on an invoice that is not a draft is not changed. The fields given change, and the text, quantity, price, cost, unit, item number, account, date, item state and dimensions the line has are sent back as they are. E-Komplet does not give a line's VAT type, EAN, ordering or catalog in its answer, so give those again when the line has them, or they may be cleared. A line with a discount needs saleDiscount. ${CHANGE_NOTE}`,
    inputShape: { items: batchItems(invoiceLineUpdateRow, 200) },
    outputShape: batchOutputShape(),
    annotations: WRITE_TOOL_ANNOTATIONS,
    upstream: [read(`${P}/invoicelines/{lineId}`), read(`${P}/invoices/{invoiceId}`), write('PUT', `${P}/invoiceLines`)],
    batch: { maxItems: 200, itemLogFields: ['lineId', 'invoiceId', 'quantity', 'salesPrice'] },
    // Lines on a draft are none of the business functions (src/functions.ts).
    functions: [],
    handler: async (client, input) =>
      sendRows(
        input.items,
        async row => {
          const current = await currentInvoiceLine(client, row.lineId);
          const body = mergedInvoiceLineBody(current, row);
          await assertDraftInvoice(client, body.invoiceId as number);
          return client.put(`${P}/invoiceLines`, [body]);
        },
        uniqueBy(input.items, row => row.lineId, 'line'),
      ),
  }),
  t('delete_invoice_lines', 'Delete Invoice Lines', {
    description: `Delete up to 100 lines of draft invoices. Each line's invoice is read just before, and a line on an invoice that is not a draft is not deleted. ${CHANGE_NOTE}`,
    inputShape: { items: batchItems(z.strictObject({ lineId: id('invoice line') }), 100) },
    outputShape: batchOutputShape(),
    annotations: WRITE_TOOL_ANNOTATIONS,
    upstream: [read(`${P}/invoicelines/{lineId}`), read(`${P}/invoices/{invoiceId}`), write('DELETE', `${P}/invoicelines`)],
    batch: { maxItems: 100, itemLogFields: ['lineId'] },
    // Deleting a draft line is none of the business functions (src/functions.ts).
    functions: [],
    handler: async (client, input) => deleteDraftInvoiceLines(client, input),
  }),
  t('delete_draft_invoices', 'Delete Draft Invoices', {
    description: `Delete up to 50 draft invoices (fakturagrundlag). Each invoice is read just before, and only one that is still a draft is deleted; a booked or sent invoice is never deleted. ${CHANGE_NOTE}`,
    inputShape: { items: batchItems(z.strictObject({ invoiceId: id('invoice') }), 50) },
    outputShape: batchOutputShape(),
    annotations: WRITE_TOOL_ANNOTATIONS,
    upstream: [read(`${P}/invoices/{invoiceId}`), write('DELETE', `${P}/invoices`)],
    batch: { maxItems: 50, itemLogFields: ['invoiceId'] },
    // Deleting a draft is none of the business functions (src/functions.ts).
    functions: [],
    handler: async (client, input) => deleteDraftInvoices(client, input),
  }),

  /* ================================================================ changes: offers */
  t('create_offer', 'Create Offer', {
    description: `Create an offer (tilbud) for a customer or a quick customer, as the offer editor does: the number comes from the site's series unless given, and price group, profit group and payment terms follow the customer. Add lines with ekomplet_add_offer_lines. ${CHANGE_NOTE}`,
    inputShape: offerFields,
    annotations: CREATE_TOOL_ANNOTATIONS,
    upstream: [write('POST', `${P}/offers`)],
    // An offer is none of the business functions (src/functions.ts).
    functions: [],
    handler: async (client, input) => {
      if (input.customerId === undefined && input.quickCustomerName === undefined) {
        throw new Error('Give customerId or quickCustomerName.');
      }
      return writeAnswer(await client.post(`${P}/offers`, [offerBody(input)]), { allOrNothing: true });
    },
  }),
  t('update_offer', 'Update Offer', {
    description: `Change an offer that is still open; only the fields given change, and an empty text clears it. A new customer clears contact person, quick customer and payment terms unless new ones are given. Accepted, rejected or closed offers are refused by E-Komplet. ${CHANGE_NOTE}`,
    inputShape: { offerId: id('offer'), ...offerFields },
    annotations: WRITE_TOOL_ANNOTATIONS,
    upstream: [write('PUT', `${P}/offers`)],
    // An offer is none of the business functions (src/functions.ts).
    functions: [],
    handler: async (client, input) => {
      const { offerId, ...fields } = input;
      return writeAnswer(await client.put(`${P}/offers`, [{ ...offerBody(fields), id: offerId }]), { allOrNothing: true });
    },
  }),
  t('update_offer_texts', 'Update Offer Texts', {
    description: `Set the title, description and note on up to 100 offers; an empty text clears it. ${CHANGE_NOTE}`,
    inputShape: {
      items: batchItems(
        z.strictObject({ offerId: id('offer'), title: z.string().max(300).optional(), description: longText(8000).optional(), note: longText(4000).optional() }),
        100,
      ),
    },
    outputShape: batchOutputShape(),
    annotations: WRITE_TOOL_ANNOTATIONS,
    upstream: [write('PUT', `${P}/offers/texts`)],
    batch: { maxItems: 100, itemLogFields: ['offerId'] },
    // Offer texts are none of the business functions (src/functions.ts).
    functions: [],
    handler: async (client, input) =>
      sendRows(
        input.items,
        row => client.put(`${P}/offers/texts`, [compact({ offerID: row.offerId, title: row.title, description: row.description, note: row.note })]),
        uniqueBy(input.items, row => row.offerId, 'offer'),
        { allOrNothing: true },
      ),
  }),
  t('add_offer_lines', 'Add Offer Lines', {
    description: `Add up to 200 lines to offers: work, items, standard items, subcontracts, free text, headers, blank lines and subtotals. Prices are worked out as in the offer editor. ${CHANGE_NOTE}`,
    inputShape: { items: batchItems(offerLineRow, 200) },
    outputShape: batchOutputShape(),
    annotations: CREATE_TOOL_ANNOTATIONS,
    upstream: [write('POST', `${P}/offers/lines`)],
    batch: { maxItems: 200, itemLogFields: ['offerId', 'lineType', 'quantity', 'salesPrice'] },
    // Offer lines are none of the business functions (src/functions.ts).
    functions: [],
    handler: async (client, input) =>
      sendRows(input.items, (row: OfferLineRow) => client.post(`${P}/offers/lines`, [offerLineBody(row)]), undefined, { allOrNothing: true }),
  }),
  t('update_offer_lines', 'Update Offer Lines', {
    description: `Change up to 200 offer lines by id. Each line is read just before, and only the fields given change; the rest stay as they are. ${CHANGE_NOTE}`,
    inputShape: { items: batchItems(offerLineUpdateRow, 200) },
    outputShape: batchOutputShape(),
    annotations: WRITE_TOOL_ANNOTATIONS,
    upstream: [read(`${P}/offers/lines/{lineId}`), write('PUT', `${P}/offers/lines`)],
    batch: { maxItems: 200, itemLogFields: ['lineId', 'offerId', 'quantity', 'salesPrice'] },
    // Offer lines are none of the business functions (src/functions.ts).
    functions: [],
    handler: async (client, input) =>
      sendRows(
        input.items,
        async row => {
          const current = await currentOfferLine(client, row.lineId);
          if (row.offerId !== undefined && row.offerId !== num(current.offerID)) {
            throw new BatchRowNotSentError('Not sent: that line belongs to another offer than the one given.');
          }
          const change = offerLineBody({ ...row, offerId: row.offerId ?? (num(current.offerID) as number), lineType: row.lineType ?? 'item' });
          if (row.lineType === undefined) delete (change as Record<string, unknown>).offerItemStateID;
          return client.put(`${P}/offers/lines`, [mergedOfferLine(current, change, row.lineId)]);
        },
        uniqueBy(input.items, row => row.lineId, 'line'),
        { allOrNothing: true },
      ),
  }),

  /* ================================================================ changes: budgets and setup */
  t('save_budget', 'Save Budget', {
    description: `Create a financial budget for an account and a period, or change one by id: amount, account, department, carrier and purpose. A change reads the budget just before, and only the fields given change. ${CHANGE_NOTE}`,
    inputShape: {
      budgetId: intId.optional().describe('Change this budget; leave out to create one.'),
      description: shortText(300).optional(),
      startDate: dateSchema.optional().describe('Needed for a new budget.'),
      endDate: dateSchema.optional().describe('Needed for a new budget.'),
      amount: money.optional().describe('Needed for a new budget.'),
      accountId: intId.optional().describe('The account (finanskonto) the budget is for. Needed for a new budget.'),
      departmentId: intId.optional(),
      carrierId: intId.optional(),
      purposeId: intId.optional(),
    },
    annotations: WRITE_TOOL_ANNOTATIONS,
    upstream: [read(`${P}/budgets/{budgetId}`), write('POST', `${P}/budgets`)],
    // A budget is none of the business functions (src/functions.ts).
    functions: [],
    handler: async (client, input) => {
      let current: Row = {};
      if (input.budgetId !== undefined) {
        // The upsert writes the budget as it is sent: what the call does not give is taken from the budget now.
        const found = rowsOf(readAnswer(await client.get(`${P}/budgets/${seg(input.budgetId, 'budgetId')}`))).find(row => num(row.id) === input.budgetId);
        if (!found) throw new BatchRowNotSentError('Not sent: E-Komplet has no budget with that id on this site.');
        current = found;
      } else if (input.startDate === undefined || input.endDate === undefined || input.amount === undefined || input.accountId === undefined) {
        throw new BatchRowNotSentError('Not sent: a new budget needs startDate, endDate, amount and accountId.');
      }
      const kept = (value: unknown) => (value === null ? undefined : value);
      return writeAnswer(
        await client.post(
          `${P}/budgets`,
          compact({
            id: input.budgetId,
            description: input.description ?? text(current.description) ?? undefined,
            startDate: dateTime(input.startDate) ?? text(current.startDate) ?? undefined,
            endDate: dateTime(input.endDate) ?? text(current.endDate) ?? undefined,
            amount: input.amount ?? num(current.amount) ?? undefined,
            finAccountID: input.accountId ?? num(current.finAccountID) ?? undefined,
            dimensionDepartmentID: input.departmentId ?? kept(current.dimensionDepartmentID),
            dimensionCarrierID: input.carrierId ?? kept(current.dimensionCarrierID),
            dimensionPurposeID: input.purposeId ?? kept(current.dimensionPurposeID),
          }),
        ),
      );
    },
  }),
  t('save_dimension', 'Save Dimension', {
    description: `Create a department, carrier (bærer) or purpose (formål), or change or deactivate one by id. These are the site's setup. ${CHANGE_NOTE}`,
    inputShape: {
      kind: z.enum(['department', 'carrier', 'purpose']),
      dimensionId: intId.optional().describe('Change this one; leave out to create one (then name is needed).'),
      ...dimensionFields,
      isActive: z.boolean().optional().describe('Only when changing one: false deactivates it.'),
    },
    annotations: WRITE_TOOL_ANNOTATIONS,
    upstream: Object.values(DIMENSIONS).flatMap(path => [write('POST', `${P}/${path}`), write('PUT', `${P}/${path}`)]),
    // Setup, none of the business functions (src/functions.ts).
    functions: [],
    handler: async (client, input) => {
      const { kind, dimensionId, isActive, ...fields } = input;
      const path = `${P}/${DIMENSIONS[kind]}`;
      if (dimensionId === undefined) {
        if (!fields.name) throw new Error('A new one needs a name.');
        if (isActive !== undefined) throw new Error('isActive is only for changing one.');
        return writeAnswer(await client.post(path, compact(fields)));
      }
      return writeAnswer(await client.put(path, compact({ id: dimensionId, ...fields, isActive })));
    },
  }),
  t('create_cost_codes', 'Create Cost Codes', {
    description: `Create cost codes (arter), sum cost codes (sumarter) or a cost code template. These are the site's setup. ${CHANGE_NOTE}`,
    inputShape: {
      kind: z.enum(['cost_code', 'sum_cost_code', 'template']),
      name: shortText(200),
      alias: shortText(50).optional(),
      color: z.string().regex(/^#?[0-9A-Fa-f]{6}$/).optional(),
      isActive: z.boolean().optional(),
      sumCostCodeIds: z.array(intId).max(100).optional().describe('cost_code: the sum cost codes it belongs to.'),
      canAddHours: z.boolean().optional().describe('cost_code only.'),
      canAddMaterials: z.boolean().optional().describe('cost_code only.'),
      canAddDirectPosts: z.boolean().optional().describe('cost_code only.'),
      costCodes: z
        .array(z.strictObject({ costCodeId: intId, sumCostCodeId: intId.optional(), ordering: z.number().int().min(0).max(10000).optional() }))
        .max(500)
        .optional()
        .describe('sum_cost_code: the cost codes in it; template: the cost codes in it.'),
      sumCostCodes: z
        .array(z.strictObject({ sumCostCodeId: intId, ordering: z.number().int().min(0).max(10000).optional() }))
        .max(500)
        .optional()
        .describe('template only.'),
    },
    annotations: CREATE_TOOL_ANNOTATIONS,
    upstream: [write('POST', `${P}/costcodes`), write('POST', `${P}/sumcostcodes`), write('POST', `${P}/costcodetemplates`)],
    // Setup, none of the business functions (src/functions.ts).
    functions: [],
    handler: async (client, input) => {
      if (input.kind === 'cost_code') {
        return writeAnswer(
          await client.post(`${P}/costcodes`, [
            compact({
              name: input.name,
              alias: input.alias,
              color: input.color,
              isActive: input.isActive,
              sumCostCodeIDs: input.sumCostCodeIds,
              canAddFitterHours: input.canAddHours,
              canAddMaterials: input.canAddMaterials,
              canAddDirectPosts: input.canAddDirectPosts,
            }),
          ]),
        );
      }
      if (input.kind === 'sum_cost_code') {
        return writeAnswer(
          await client.post(`${P}/sumcostcodes`, [
            compact({
              name: input.name,
              alias: input.alias,
              color: input.color,
              isActive: input.isActive,
              relatedCostCodes: input.costCodes?.map(code => compact({ costCodeId: code.costCodeId, sumOrdering: code.ordering })),
            }),
          ]),
        );
      }
      return writeAnswer(
        await client.post(`${P}/costcodetemplates`, [
          compact({
            name: input.name,
            isActive: input.isActive,
            costCodes: input.costCodes?.map(code => compact({ costCodeID: code.costCodeId, sumCostCodeID: code.sumCostCodeId, ordering: code.ordering })),
            sumCostCodes: input.sumCostCodes?.map(code => compact({ sumCostCodeID: code.sumCostCodeId, ordering: code.ordering })),
          }),
        ]),
      );
    },
  }),
  t('create_units', 'Create Units', {
    description: `Create units the site measures in (stk., meter, timer); all or none. These are the site's setup. ${CHANGE_NOTE}`,
    inputShape: {
      units: z
        .array(z.strictObject({ name: shortText(50), shortName: z.string().trim().min(1).max(4) }))
        .min(1)
        .max(500),
    },
    annotations: CREATE_TOOL_ANNOTATIONS,
    upstream: [write('POST', `${P}/units`)],
    // Setup, none of the business functions (src/functions.ts).
    functions: [],
    handler: async (client, input) =>
      writeAnswer(await client.post(`${P}/units`, { units: input.units.map(unit => ({ unitName: unit.name, unitShortName: unit.shortName })) })),
  }),

  /* ================================================================ changes: user roles */
  t('change_user_roles', 'Change User Roles', {
    description: `Give a user roles in E-Komplet, or take roles away. Role ids come from ekomplet_list_setup roles. ${CHANGE_NOTE}`,
    inputShape: {
      userId: guidSchema,
      add: z.array(guidSchema).max(50).optional(),
      remove: z.array(guidSchema).max(50).optional(),
    },
    annotations: WRITE_TOOL_ANNOTATIONS,
    upstream: [write('POST', `${P}/roles/user/add`), write('POST', `${P}/roles/user/remove`)],
    // A role can be an administrator role: both functions.
    functions: ['user.assign_role', 'user.grant_admin'],
    handler: async (client, input) => {
      if (!input.add?.length && !input.remove?.length) throw new Error('Give roles to add or remove.');
      const added = input.add?.length
        ? writeAnswer(await client.post(`${P}/roles/user/add`, { userID: input.userId, roleIDs: input.add }))
        : undefined;
      const removed = input.remove?.length
        ? writeAnswer(await client.post(`${P}/roles/user/remove`, { userID: input.userId, roleIDs: input.remove }))
        : undefined;
      return compact({ added, removed });
    },
  }),
];

/** Bank fields in E-Komplet's answers (the supplier's or the company's account): left out of every read here. */
const BANK_FIELDS: ReadonlySet<string> = new Set([
  'iban',
  'swift',
  'swiftbic',
  'accountNumber',
  'registrationNumber',
  'bankNumber',
  'fiNumber',
  'fiAccount',
  'fiType',
  'fiCode',
]);

/** A copy of an answer without bank fields (BANK_FIELDS), at any depth. No tool needs them to do its job. */
function withoutBankFields(value: unknown, depth = 0): unknown {
  if (depth > 64 || typeof value !== 'object' || value === null) return value;
  if (Array.isArray(value)) return value.map(entry => withoutBankFields(entry, depth + 1));
  return Object.fromEntries(
    Object.entries(value as Row)
      .filter(([key]) => !BANK_FIELDS.has(key))
      .map(([key, entry]) => [key, withoutBankFields(entry, depth + 1)]),
  );
}

/** Our text when E-Komplet reported an error on a project invoice and the project has draft invoices. */
export const PROJECT_INVOICE_UNCERTAIN_TEXT =
  "E-Komplet reported an error on the invoice, but it may have made it all the same: these are the project's draft invoices now. Do not create it again; check them in E-Komplet.";

/** The draft invoices (fakturagrundlag) of the project with this number, in a short form. */
async function projectDrafts(client: UpstreamClient, projectNumber: string): Promise<Row[]> {
  const answer = readAnswer(
    await client.get(`${P}/invoices`, { searchAttribute: 'ProjectReference', searchOperator: 'Equals', search: projectNumber, page: 1, pagesize: 100 }),
  );
  return rowsOf(answer)
    .filter(row => row.isDraft === true)
    .map(row => ({
      invoiceId: idOf(row.id),
      date: text(row.date)?.slice(0, 10) ?? null,
      createdDate: text(row.createdDate) ?? null,
      total: num(row.price),
      title: text(row.title),
    }));
}

/** The path for a list of contacts or addresses: by one owner, by id, or all. */
function byOne(
  resource: 'associatedpeople' | 'associatedaddresses',
  input: { customerId?: number; supplierId?: number; projectId?: number; worksheetId?: number; contactId?: number; addressId?: number },
): string {
  const given = [
    ['debtor', input.customerId],
    ['wholesaler', input.supplierId],
    ['project', input.projectId],
    ['worksheet', input.worksheetId],
    ['', input.contactId ?? input.addressId],
  ].filter(([, value]) => value !== undefined) as Array<[string, number]>;
  if (given.length > 1) throw new Error('Give at most one of the ids.');
  const [owner, value] = given[0] ?? ['', undefined];
  if (value === undefined) return `${P}/${resource}`;
  return owner ? `${P}/${resource}/${owner}/${seg(value, 'id')}` : `${P}/${resource}/${seg(value, 'id')}`;
}

function worksheetBody(row: WorksheetRow, projectId: number) {
  return compact({
    externalWorksheetDTO: compact({
      projectID: projectId,
      fitterID: row.employeeId,
      startDate: dateTime(row.startDate),
      startTime: dateTime(row.startTime),
      description: row.description,
      fitterNote: row.employeeNote,
      associatedPersonID: row.contactPersonId,
      address: row.address,
      addressDescription: row.addressNote,
      personDescription: row.contactNote,
    }),
    calendarEventsDTOs: row.calendarEvent
      ? [
          compact({
            title: row.calendarEvent.title,
            description: row.calendarEvent.description,
            start: dateTime(row.calendarEvent.start),
            end: dateTime(row.calendarEvent.end),
            isAllDay: row.calendarEvent.isAllDay,
            categoryID: row.calendarEvent.categoryId,
            isLocked: row.calendarEvent.isLocked,
            fitterIDS: row.calendarEvent.employeeIds,
          }),
        ]
      : undefined,
  });
}

/** A worksheet's start date and status as E-Komplet gives them now, read just before a change. */
interface WorksheetNow {
  startDate: string;
  status: 0 | 1 | 2;
}

/** E-Komplet's primary status names (statusEnum) for the three statuses the API may set. */
const WORKSHEET_STATUS_NAMES: Record<string, 0 | 1 | 2> = { notstarted: 0, inprogress: 1, partiallycompleted: 2 };

/**
 * A worksheet as E-Komplet gives it now: its start date and status. PATCH /worksheets cannot leave them out (they are not
 * nullable, and a status change needs the worksheet's current start date), so both are always sent: the current ones
 * unless new ones are given. A worksheet that is completed, closed or exported cannot be changed by the API's three
 * statuses, and is refused before anything is sent.
 */
async function currentWorksheet(client: UpstreamClient, worksheetId: number): Promise<WorksheetNow> {
  const row = rowsOf(readAnswer(await client.get(`${P}/worksheets/${seg(worksheetId, 'worksheetId')}`))).find(entry => num(entry.id) === worksheetId);
  if (!row) throw new BatchRowNotSentError('Not sent: E-Komplet has no worksheet with that id on this site.');
  const startDate = text(row.startDate);
  const named = (text(row.statusEnum) ?? '').replace(/[\s_-]/g, '').toLowerCase();
  const status = typeof row.statusEnum === 'number' && [0, 1, 2].includes(row.statusEnum) ? (row.statusEnum as 0 | 1 | 2) : WORKSHEET_STATUS_NAMES[named];
  if (status === undefined) {
    throw new BatchRowNotSentError('Not sent: the worksheet is completed, closed or exported (or its status is unknown); E-Komplet does not let the API change it.');
  }
  if (startDate === null) throw new BatchRowNotSentError('Not sent: E-Komplet gave no start date for the worksheet, and a change must send it.');
  return { startDate, status };
}

function worksheetUpdateBody(row: WorksheetUpdateRow, current: WorksheetNow) {
  return compact({
    worksheetID: row.worksheetId,
    fitterID: row.employeeId,
    projectID: row.projectId,
    startDate: dateTime(row.startDate) ?? current.startDate,
    status: row.status === undefined ? current.status : WORKSHEET_STATUS[row.status],
    description: row.description,
    fitterNote: row.employeeNote,
    projectCostCodeID: row.projectCostCodeId,
    associatedAddressID: row.addressId,
    associatedAddress: row.address,
    associatedAddress2: row.address2,
    associatedAddressZipCode: row.zipCode,
    associatedAddressDescription: row.addressNote,
    associatedPersonID: row.contactPersonId,
    associatedPersonName: row.contactName,
    associatedPersonPhone: row.contactPhone,
    associatedPersonEmail: row.contactEmail,
    associatedPersonDescription: row.contactNote,
  });
}

function employeeBody(input: {
  employeeNumber: string;
  name: string;
  startDate: string;
  endDate?: string;
  email?: string;
  phone?: string;
  jobPosition?: string;
  note?: string;
  isPlannable?: boolean;
  isSalesPerson?: boolean;
  isShownInHourSummaries?: boolean;
  costCodeId?: number;
  sumCostCodeId?: number;
}) {
  // No salary id, salary period, salary export, user link or locations: pay and rights are set in E-Komplet.
  return compact({
    employeeNumber: input.employeeNumber,
    name: input.name,
    startDate: dateTime(input.startDate),
    endDate: dateTime(input.endDate),
    email: input.email,
    phone: input.phone,
    jobPosition: input.jobPosition,
    note: input.note,
    isPlannable: input.isPlannable,
    isSalesPerson: input.isSalesPerson,
    isShownInHourSummaries: input.isShownInHourSummaries,
    costCodeID: input.costCodeId,
    sumCostCodeID: input.sumCostCodeId,
  });
}

/** The answer of a batch tool, as its handler returns it (src/batch.ts). */
export function asBatchOutcome(tool: ToolDefinition, data: unknown): BatchOutcome | undefined {
  if (!tool.batch || typeof data !== 'object' || data === null) return undefined;
  const outcome = data as Partial<BatchOutcome>;
  return Array.isArray(outcome.items) && typeof outcome.total === 'number' ? (outcome as BatchOutcome) : undefined;
}

export function findTool(name: string): ToolDefinition | undefined {
  return EKOMPLET_TOOLS.find(tool => tool.name === name);
}

/** Validate the tool policy environment. Cheap; runs for every server instance. */
export function validateToolConfig(): void {
  validatePolicyConfig(EKOMPLET_TOOLS.map(tool => tool.name));
}

/**
 * Startup checks for entry points (transports, gateway): tool policy plus a
 * writable audit log. The audit check is not repeated per HTTP request, so
 * read tools keep working if the log becomes unwritable later; write tools
 * then fail closed when their start record cannot be written.
 */
export function validateStartupConfig(): void {
  validateToolConfig();
  assertAuditLogWritable();
}

/** Tools enabled on this instance (EKOMPLET_DISABLED_TOOLS removes them entirely). */
export function enabledTools(): ToolDefinition[] {
  return EKOMPLET_TOOLS.filter(tool => !isToolDisabled(tool.name));
}

export function registerTools(server: McpServer, client: RedactingClient): void {
  validateToolConfig();
  for (const tool of enabledTools()) {
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        inputSchema: tool.inputSchema,
        ...(tool.outputSchema ? { outputSchema: tool.outputSchema } : {}),
        annotations: tool.annotations,
      },
      async (input: Record<string, unknown>) => {
        try {
          // In a scope with this server's redactor, like a gateway call: audit records and context are redacted.
          return mcpToolResult(tool, await runInCallScope({ redactor: client.redactor }, () => executeTool(tool, client, input)));
        } catch (error) {
          // Central redaction with this instance's secrets: no error text reaches the client unredacted.
          return {
            isError: true,
            content: [{ type: 'text' as const, text: formatUnknownError(error, client.redactor) }],
          };
        }
      },
    );
  }
}

/* ------------------------------------------------------------------ the outcome of a failed change */

const CHANGE_OUTCOME = new WeakMap<object, ChangeOutcome>();

/**
 * The outcome of a change tool's call that ended in an error, as executeTool noted it: `not_sent` when no write request
 * was made, `refused` when E-Komplet answered the one write and did nothing, `unknown` when the change may have been
 * carried out. Undefined for a read tool's error. A host shows it as a field next to the text (GatewayToolResult).
 */
export function changeOutcomeOf(error: unknown): ChangeOutcome | undefined {
  return typeof error === 'object' && error !== null ? CHANGE_OUTCOME.get(error) : undefined;
}

function noteOutcome(error: unknown, outcome: ChangeOutcome): void {
  if (typeof error === 'object' && error !== null && !CHANGE_OUTCOME.has(error)) CHANGE_OUTCOME.set(error, outcome);
}

/** The outcome of an error, from what it is and how many write requests the call made before it. */
function outcomeOfError(error: unknown, writes: number): ChangeOutcome {
  if (writes === 0) return 'not_sent';
  if (writes === 1 && error instanceof EkompletRefusedError) return 'refused';
  if (writes === 1 && error instanceof EkompletHttpError && error.status >= 400 && error.status < 500 && error.status !== 408) return 'refused';
  return 'unknown';
}

/** A view of the client that counts the write requests (POST, PUT, PATCH, DELETE) it was asked to make. */
function countingWrites(client: UpstreamClient): { client: UpstreamClient; writes: () => number } {
  let writes = 0;
  const counted = <T>(call: () => Promise<T>): Promise<T> => {
    writes += 1;
    return call();
  };
  return {
    client: {
      get: (path, query) => client.get(path, query),
      getBinary: (path, query) => client.getBinary(path, query),
      search: (path, body, query) => client.search(path, body, query),
      post: (path, body, query) => counted(() => client.post(path, body, query)),
      put: (path, body) => counted(() => client.put(path, body)),
      patch: (path, body) => counted(() => client.patch(path, body)),
      delete: (path, body) => counted(() => client.delete(path, body)),
    },
    writes: () => writes,
  };
}

/** Optional call context supplied by an embedding host. */
export interface CallContext {
  /** Caller identity, recorded in audit events. */
  caller?: string;
  /** Request id to reuse in audit events, for correlation with the host's own log. */
  requestId?: string;
  /**
   * Gateway only: the person to act as, as the host verified them (src/act-as.ts). Never written to audit events.
   * Without it the call runs as the key's own user.
   */
  actAs?: ActAs;
}

function contextString(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  // Redacted before it is cut short: a cut key would no longer match the redactor.
  const trimmed = redactInScope(value).trim();
  return trimmed ? trimmed.slice(0, max) : undefined;
}

/** Normalise a host-supplied context; malformed values are ignored. */
export function normaliseCallContext(context: unknown): { requestId: string; caller?: string } {
  const value = (context && typeof context === 'object' ? context : {}) as Record<string, unknown>;
  return {
    requestId: contextString(value.requestId, 200) ?? newRequestId(),
    caller: contextString(value.caller, 320),
  };
}

/**
 * Run one validated tool call through the instance policy and the audit
 * log. Used by both the MCP server and the gateway entry point.
 */
export async function executeTool(
  tool: ToolDefinition,
  client: RedactingClient,
  input: Record<string, unknown>,
  context?: CallContext,
): Promise<unknown> {
  const { requestId, caller } = normaliseCallContext(context);
  // A batch is audited as one call with its number of rows; the outcome per row goes in the finish record as counts.
  const rows = tool.batch && Array.isArray(input.items) ? input.items.length : undefined;
  const target = rows === undefined ? auditTarget(input) : { ...auditTarget(input), items: rows };
  const { redactor } = client;

  const policy = checkToolPolicy(tool.name, tool.annotations.readOnlyHint);
  const inputPolicy = policy.allowed ? checkInputPolicy(tool.name, input) : policy;
  if (!inputPolicy.allowed) {
    await writeAuditEvent(
      { requestId, tool: tool.name, caller, action: 'policy_denied', target, reason: inputPolicy.reason },
      { redactor },
    );
    const denied = new Error(inputPolicy.reason);
    if (!tool.annotations.readOnlyHint) noteOutcome(denied, 'not_sent');
    throw denied;
  }

  // Write tools fail closed: no write runs without its start record.
  await writeAuditEvent(
    { requestId, tool: tool.name, caller, action: 'start', target, reason: policy.reason },
    { required: !tool.annotations.readOnlyHint, redactor },
  );
  const startedAt = performance.now();

  // A change tool's client counts its write requests, so an error can say whether anything was sent (changeOutcomeOf).
  const counting = tool.annotations.readOnlyHint ? undefined : countingWrites(client);
  try {
    const handlerClient = counting ? counting.client : readOnlyClient(client, tool.name);
    const result = await tool.handler(handlerClient, input as never);
    const batch = asBatchOutcome(tool, result);
    await writeAuditEvent({
      requestId,
      tool: tool.name,
      caller,
      action: 'finish',
      target: batch ? { ...target, ok: batch.ok, failed: batch.failed, unknown: batch.unknown } : target,
      status: batch && batchChangedNothing(batch) ? 'error' : 'ok',
      durationMs: Math.round(performance.now() - startedAt),
    }, { redactor });
    return result;
  } catch (error) {
    await writeAuditEvent({
      requestId,
      tool: tool.name,
      caller,
      action: 'error',
      target,
      status: 'error',
      durationMs: Math.round(performance.now() - startedAt),
      error,
    }, { redactor });
    if (counting) noteOutcome(error, outcomeOfError(error, counting.writes()));
    throw error;
  }
}

const MAX_REJECTED_FIELDS = 20;
const MAX_REJECTED_FIELD_LENGTH = 64;

/** Audit a call rejected before execution (unknown tool or invalid input); field names only. */
export async function auditRejectedCall(
  toolName: string,
  input: unknown,
  reason: string,
  context?: unknown,
): Promise<void> {
  const { requestId, caller } = normaliseCallContext(context);
  const fields =
    input && typeof input === 'object' && !Array.isArray(input)
      ? Object.keys(input)
          .sort()
          .slice(0, MAX_REJECTED_FIELDS)
          .map(key => redactInScope(key).slice(0, MAX_REJECTED_FIELD_LENGTH))
      : [];
  await writeAuditEvent({
    requestId,
    tool: redactInScope(toolName).slice(0, 100),
    caller,
    action: 'rejected',
    target: { fields },
    reason: redactInScope(reason).slice(0, 200),
  });
}

/** Compact JSON (no pretty-printing): indentation only costs tokens. */
export function compactJson(data: unknown): string {
  return JSON.stringify(data ?? null);
}

/** In front of an answer that did not fit the tool's fixed form: the call went through, the data is below as text. */
export const OUTPUT_NOT_IN_FORM_NOTE =
  "The call succeeded, but the answer did not match the tool's declared output form, so it is given as text only below. Do not repeat the call.";

/**
 * The MCP result of a successful call. A tool with a fixed form returns its data as structuredContent too, after
 * checking it against the form; the JSON text stays first for clients that read only text. An answer that does not fit
 * is never refused: it goes on as text only, behind a note that the call succeeded, marked as an error for the protocol
 * only, because a client that has the form refuses a successful answer without structuredContent (and so does the
 * SDK's own server).
 */
export function mcpToolResult(tool: ToolDefinition, data: unknown) {
  const content: Array<{ type: 'text'; text: string }> = [{ type: 'text', text: compactJson(data) }];
  // A batch says first what happened to its rows (src/batch.ts). It is an error only when every row certainly failed.
  const batch = asBatchOutcome(tool, data);
  if (batch) {
    content.unshift({ type: 'text', text: batchSummary(batch) });
    if (batchChangedNothing(batch)) {
      if (tool.returnsUpstreamContent) content.push({ type: 'text', text: UNTRUSTED_RESULT_NOTE });
      return { isError: true, content };
    }
  }
  if (tool.returnsUpstreamContent) {
    content.push({ type: 'text', text: UNTRUSTED_RESULT_NOTE });
  }
  if (!tool.outputSchema) return { content };
  if (!tool.outputSchema.safeParse(data).success) {
    return { isError: true, content: [{ type: 'text' as const, text: OUTPUT_NOT_IN_FORM_NOTE }, ...content] };
  }
  return { content, structuredContent: data as Record<string, unknown> };
}
