export interface GraphQLField {
  name: string;
  type: string;
  args?: Array<{ name: string; type: string }>;
}

export interface GraphQLType {
  name: string;
  fields: GraphQLField[];
}

export interface ParsedSchema {
  queries: GraphQLField[];
  mutations: GraphQLField[];
  subscriptions: GraphQLField[];
  types: GraphQLType[];
}

/**
 * Parse arguments from a GraphQL schema string
 * @param argsString - String containing arguments in format "(arg1: Type1, arg2: Type2)"
 * @returns Array of argument objects with name and type
 */
export const parseArgs = (argsString: string): Array<{ name: string; type: string }> => {
  const args: Array<{ name: string; type: string }> = [];
  const argRegex = /(\w+)\s*:\s*([^,)]+)/g;
  let match;
  while ((match = argRegex.exec(argsString)) !== null) {
    args.push({
      name: match[1],
      type: match[2].trim()
    });
  }
  return args;
};

/**
 * Reduce a schema to what the parser reads: remove descriptions ("""block""" and
 * "line"), # comments and directives (`@all`, `@eq`, `@whereConditions(columns: [..])`).
 * Description text can hold colons and braces that would be read as fields or end a
 * type early, and a directive's own parentheses would end a field's argument list
 * early. None of these change a field's name or type.
 */
const stripDescriptionsAndComments = (schema: string): string =>
  schema
    .replace(/"""[\s\S]*?"""/g, '')
    .replace(/"(?:[^"\\\n]|\\.)*"/g, '""')
    .replace(/#[^\n]*/g, '')
    .replace(/@\w+(?:\s*\([^()]*\))?/g, '');

// A type reference such as `String`, `ID!`, `[Project!]!` or `[[Int]]`. Matching the
// reference itself, rather than the rest of the line, keeps fields that share a line
// (`type Query { a: String b: Int }`) apart and leaves trailing directives out of the type.
const TYPE_REF = '(?:\\[\\s*)*[A-Za-z_]\\w*\\s*!?(?:\\s*\\]\\s*!?)*';

/**
 * Read the fields out of a type body: `name(args): Type` entries separated by
 * newlines or spaces.
 */
const parseFields = (body: string): GraphQLField[] => {
  const fields: GraphQLField[] = [];
  const fieldRegex = new RegExp(`(\\w+)(\\([^)]*\\))?\\s*:\\s*(${TYPE_REF})`, 'g');
  let match;
  while ((match = fieldRegex.exec(body)) !== null) {
    fields.push({
      name: match[1],
      type: match[3].replace(/\s+/g, ''),
      args: match[2] ? parseArgs(match[2]) : undefined
    });
  }
  return fields;
};

/**
 * Parse GraphQL schema content and extract queries, mutations, subscriptions, and types
 * @param schemaContent - Raw GraphQL schema string
 * @returns Parsed schema with all operations and types
 */
export const parseGraphQLSchema = (schemaContent: string): ParsedSchema => {
  const parsed: ParsedSchema = {
    queries: [],
    mutations: [],
    subscriptions: [],
    types: []
  };

  const schema = stripDescriptionsAndComments(schemaContent);

  const rootFields = (typeName: string): GraphQLField[] => {
    const match = schema.match(new RegExp(`type\\s+${typeName}\\s*\\{([^}]*)\\}`, 's'));
    return match ? parseFields(match[1]) : [];
  };
  parsed.queries = rootFields('Query');
  parsed.mutations = rootFields('Mutation');
  parsed.subscriptions = rootFields('Subscription');

  // Parse all other types (excluding Query, Mutation, Subscription, and scalars)
  const typeRegex = /type\s+(\w+)(?!\s*@)\s*\{([^}]*)\}/gs;
  let typeMatch;
  while ((typeMatch = typeRegex.exec(schema)) !== null) {
    const typeName = typeMatch[1];
    // Skip Query, Mutation, and Subscription as they're already parsed
    if (typeName === 'Query' || typeName === 'Mutation' || typeName === 'Subscription') {
      continue;
    }

    parsed.types.push({
      name: typeName,
      fields: parseFields(typeMatch[2])
    });
  }

  return parsed;
};

/**
 * Load and parse a GraphQL schema file
 * @param filePath - Absolute path to the schema file
 * @returns Promise resolving to parsed schema or null on error
 */
export const loadSchemaFile = async (filePath: string): Promise<ParsedSchema | null> => {
  try {
    if (typeof window !== 'undefined' && (window as any).electron?.files?.read) {
      const content = await (window as any).electron.files.read(filePath);
      if (content && typeof content === 'string') {
        return parseGraphQLSchema(content);
      }
    }
    return null;
  } catch (error) {
    console.error('Failed to load schema file:', error);
    return null;
  }
};

/**
 * Parse an existing GraphQL query to extract field selections
 * @param queryBody - The query string to parse
 * @param operationName - Name of the operation to extract fields for
 * @returns Set of selected field names
 */
export const parseQueryFields = (queryBody: string, operationName: string): Set<string> => {
  const fieldMatches = queryBody.match(new RegExp(`${operationName}[^{]*{([^}]*)}`, 's'));
  const parsedFields = new Set<string>();
  
  if (fieldMatches && fieldMatches[1]) {
    const fieldsText = fieldMatches[1];
    const fieldNames = fieldsText
      .split('\n')
      .map((line: string) => line.trim())
      .filter((line: string) => line && !line.startsWith('#'))
      .map((line: string) => line.split(/[\s(:]/)[0])
      .filter(Boolean);
    
    fieldNames.forEach(name => parsedFields.add(name));
  }
  
  return parsedFields;
};

/**
 * Check if an operation is present in a query body
 * @param queryBody - The query string to check
 * @param operationName - Name of the operation to look for
 * @returns True if operation is present
 */
export const isOperationInQuery = (queryBody: string, operationName: string): boolean => {
  const operationPattern = new RegExp(`\\b${operationName}\\b`, 'i'); // 'i' flag for case-insensitive
  return operationPattern.test(queryBody);
};

/**
 * Extract variable definitions from a GraphQL query
 * @param queryText - The GraphQL query string
 * @returns Object with variable names as keys and their types as values
 */
export const extractVariablesFromQuery = (queryText: string): Record<string, string> => {
  const variables: Record<string, string> = {};
  
  // Match all variable declarations in the query headers
  // Pattern: $variableName: Type or $variableName: Type!
  const variablePattern = /\$(\w+)\s*:\s*([^,)]+)/g;
  let match;
  
  while ((match = variablePattern.exec(queryText)) !== null) {
    const varName = match[1];
    const varType = match[2].trim();
    variables[varName] = varType;
  }
  
  return variables;
};

/**
 * Generate default variable values based on GraphQL type
 * @param typeName - GraphQL type (e.g., "String!", "Int", "[String]")
 * @returns Default value for the type
 */
export const getDefaultValueForType = (typeName: string): any => {
  const baseType = typeName.replace(/[!\[\]]/g, '');
  const isArray = typeName.includes('[');
  const isRequired = typeName.includes('!');
  
  if (isArray) {
    return [];
  }
  
  switch (baseType) {
    case 'String':
      return '';
    case 'Int':
    case 'Float':
      return 0;
    case 'Boolean':
      return false;
    case 'ID':
      return '';
    default:
      return null; // For custom types
  }
};

/**
 * Create variables JSON object from query with default values
 * @param queryText - The GraphQL query string
 * @param existingVariables - Existing variable values to preserve
 * @param operationName - Specific operation to extract variables from (optional)
 * @param selectedArgs - Set of argument names that are selected/checked (optional)
 * @returns JSON string of variables with defaults
 */
export const generateVariablesFromQuery = (
  queryText: string, 
  existingVariables?: Record<string, any>,
  operationName?: string,
  selectedArgs?: Set<string>
): string => {
  // If operationName is provided, filter to only that operation's variables
  let relevantQuery = queryText;
  if (operationName) {
    // Extract only the specific operation's variable declarations from the header
    // Pattern: (query|mutation|subscription) OperationName($var1: Type1, $var2: Type2) { ... }
    const operationPattern = new RegExp(
      `(query|mutation|subscription)\\s+${operationName}\\s*\\(([^)]+)\\)\\s*\\{`,
      's'
    );
    const match = queryText.match(operationPattern);
    
    if (match) {
      // Extract just the parameter list from this specific operation
      const paramList = match[2];
      relevantQuery = paramList;
    } else {
      // If no match found, try without parameters
      const noParamsPattern = new RegExp(
        `(query|mutation|subscription)\\s+${operationName}\\s*\\{`,
        's'
      );
      if (queryText.match(noParamsPattern)) {
        relevantQuery = ''; // No variables for this operation
      }
    }
  }
  
  const extractedVars = extractVariablesFromQuery(relevantQuery);
  const variables: Record<string, any> = {};
  
  // Parse existing variables if provided
  let existing: Record<string, any> = {};
  if (existingVariables && typeof existingVariables === 'object') {
    existing = existingVariables;
  } else if (typeof existingVariables === 'string') {
    try {
      existing = JSON.parse(existingVariables);
    } catch (e) {
      // Ignore parse errors
    }
  }
  
  // Detect a simple rename: exactly one variable name disappeared from the
  // query and exactly one new one appeared. Renaming a $var is not the same
  // as deleting one variable and adding an unrelated one — carry the old
  // value over under the new name instead of resetting it to a type default.
  const newNames = Object.keys(extractedVars).filter((n) => !(n in existing));
  const removedNames = Object.keys(existing).filter((n) => !(n in extractedVars));
  const renamedFrom = newNames.length === 1 && removedNames.length === 1 ? removedNames[0] : null;

  // For each extracted variable, use existing value (or the renamed-from
  // value) or generate a default. Only include if no selectedArgs filter,
  // or if the arg is selected.
  for (const [varName, varType] of Object.entries(extractedVars)) {
    // Skip if selectedArgs is provided and this arg is not selected
    if (selectedArgs && selectedArgs.size > 0 && !selectedArgs.has(varName)) {
      continue;
    }

    if (varName in existing) {
      variables[varName] = existing[varName];
    } else if (renamedFrom && varName === newNames[0]) {
      variables[varName] = existing[renamedFrom];
    } else {
      variables[varName] = getDefaultValueForType(varType);
    }
  }

  return JSON.stringify(variables, null, 2);
};

const sortKeysDeep = (value: any): any => {
  if (Array.isArray(value)) return value.map(sortKeysDeep);
  if (value && typeof value === "object") {
    return Object.keys(value)
      .sort()
      .reduce((acc: Record<string, any>, key) => {
        acc[key] = sortKeysDeep(value[key]);
        return acc;
      }, {});
  }
  return value;
};

/**
 * Compares two JSON variable strings for equivalence regardless of key order.
 * generateVariablesFromQuery emits keys in query-declaration order, which
 * commonly differs from the on-disk key order without any real content change.
 */
export const areVariablesJSONEquivalent = (a: string, b: string): boolean => {
  if (a === b) return true;
  try {
    return JSON.stringify(sortKeysDeep(JSON.parse(a))) === JSON.stringify(sortKeysDeep(JSON.parse(b)));
  } catch {
    return false;
  }
};
