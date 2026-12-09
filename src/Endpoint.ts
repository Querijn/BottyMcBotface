import Discord = require("discord.js");
import { fileBackedObject } from "./FileBackedObject";
import { PersonalSettings, SharedSettings } from "./SharedSettings";
import { levenshteinDistance } from "./LevenshteinDistance";
import InteractionManager from "./InteractionManager";
import { setTimeout } from "timers";

type EndpointName = string;
type Endpoints = EndpointName[];

interface EndpointsState {
    endpoints: Endpoints;
    lastUpdate: Date;
}

/**
 *  Posts links to api endpoints
 *
 */
export default class Endpoint {
    private endpoints: EndpointsState;
    private baseUrl: string;
    private maxDistance: number;
    private aliases: { [key: string]: string[] };
    private timeOut: NodeJS.Timeout | null;
    private timeOutDuration: number;

    public constructor(sharedSettings: SharedSettings, endpointFile: string, interactionManager?: InteractionManager) {
        console.log("Requested Endpoint extension.");
        this.baseUrl = sharedSettings.endpoint.baseUrl;
        this.maxDistance = sharedSettings.endpoint.maxDistance;
        this.aliases = sharedSettings.endpoint.aliases || {};
        this.timeOutDuration = sharedSettings.endpoint.timeOutDuration;
        this.endpoints = fileBackedObject(endpointFile, "www/" + endpointFile);
        this.updateEndpoints();

        this.interactionCommands().forEach(command => interactionManager?.addSlashCommand(command.toJSON(), true, false, this.onInteraction.bind(this)));
    }

    private interactionCommands() {
        return [
            new Discord.SlashCommandBuilder()
                .setName("endpoints")
                .setDescription("Lists all the endpoints of the Riot API")
                .addBooleanOption(opt => opt
                    .setName("ephemeral")
                    .setDescription("Make the response only visible to you")
                ),
            new Discord.SlashCommandBuilder()
                .setName("endpoint")
                .setDescription("Links the documentation of a Riot API endpoint")
                .addStringOption(opt => opt
                    .setName("name")
                    .setDescription("Name of the endpoint")
                    .setAutocomplete(true)
                    .setRequired(true)
                ).addBooleanOption(opt => opt
                    .setName("ephemeral")
                    .setDescription("Make the response only visible to you")
                ),
        ];
    }

    public async onInteraction(interaction: Discord.CommandInteraction | Discord.AutocompleteInteraction) {
        const endpoints = this.endpoints.endpoints;

        if (interaction.isAutocomplete()) {
            if (endpoints === undefined) return interaction.respond([]);
            const autocompleteText = interaction.options.getFocused(true).value.toLowerCase();
            const startsWithEndpoints = endpoints.filter(endpoint => endpoint.startsWith(autocompleteText));
            const matchingEndpoints = endpoints.filter(endpoint => !endpoint.startsWith(autocompleteText) && endpoint.indexOf(autocompleteText) !== -1);
            const responses = [...startsWithEndpoints, ...matchingEndpoints].map(endpoint => { return {name: endpoint, value: endpoint} });
            return interaction.respond(responses.slice(0, 25)).catch((e) => console.error("Autocomplete interaction response failed", e.stack));
        }

        if (!interaction.isChatInputCommand()) return;

        const ephemeral = interaction.options.get("ephemeral")?.value as boolean ?? false;
        const flags = ephemeral ? Discord.MessageFlags.Ephemeral : [];

        if (endpoints === undefined) {
            return interaction.reply({content: "Sorry, endpoints are not yet initialized!", flags: Discord.MessageFlags.Ephemeral});
        }

        if (interaction.commandName === "endpoints") {
            const messages: string[] = [];
            let content = "The Riot API has the following endpoints available:\n";

            for (const endpoint of endpoints) {
                const newContent = `- ${endpoint}: ${this.baseUrl + endpoint}\n`;
                if (content.length + newContent.length > 2000) {
                    messages.push(content);
                    content = "";
                }
                content += newContent;
            }
            if (content.length != 0) messages.push(content);

            await interaction.reply({content: messages[0], flags});
            for (const message of messages.slice(1)) {
                await interaction.followUp({content: message, flags});
            }
            return;
        }

        if (interaction.commandName === "endpoint") {
            const name = interaction.options.get("name")?.value?.toString().toLowerCase() || "";

            const exactEndpoint = endpoints.find(endpoint => endpoint === name);
            if (exactEndpoint) {
                return interaction.reply({content: this.baseUrl + exactEndpoint, flags});
            }

            let minDist = Infinity;
            let minEndpoint = null;

            for (const endpoint of endpoints) {
                const dist = this.calculateEndpointAndSynonymsDist(endpoint, name);
                if (dist < minDist) {
                    minDist = dist;
                    minEndpoint = endpoint;
                }
            }

            if (minEndpoint != null && minDist < this.maxDistance) {
                return interaction.reply({content: this.baseUrl + minEndpoint, flags});
            }
            return interaction.reply({content: "Could not find requested endpoint!", flags: Discord.MessageFlags.Ephemeral});
        }

        throw new Error("Unknown command");
    }

    public onEndpoint(message: Discord.Message, isAdmin: boolean, command: string, args: string[]) {
        if (!message.channel.isSendable()) return;
        if (this.endpoints.endpoints === undefined) {
            message.channel.send("Sorry, endpoints are not yet initialized!");
            return;
        }

        // If message is empty, send back list
        const argsString = args.reduce((prev, current) => prev + current, "");
        if (argsString.length === 0) {
            return this.onList(message, isAdmin, command, args);
        }

        let minDist = Infinity;
        let minEndpoint = null;

        for (const endpoint of this.endpoints.endpoints) {
            const dist = this.calculateEndpointAndSynonymsDist(endpoint, argsString);
            if (dist < minDist) {
                minDist = dist;
                minEndpoint = endpoint;
            }
        }

        if (minEndpoint != null && minDist < this.maxDistance) {
            message.channel.send(this.baseUrl + minEndpoint);
        } else {
            message.channel.send("Could not find requested endpoint!");
        }
    }

    public onList(message: Discord.Message, isAdmin: boolean, command: string, args: string[]) {
        if (!message.channel.isSendable()) return;
        if (this.endpoints.endpoints === undefined) {
            message.channel.send("Sorry, endpoints are not yet initialized!");
            return;
        }

        let content = "The Riot API has the following endpoints available:\n";

        for (const endpoint of this.endpoints.endpoints) {
            const newContent = `- ${endpoint}: ${this.baseUrl + endpoint}\n`;
            if (content.length + newContent.length > 2000) {
                message.channel.send(content);
                content = "";
            }
            content += newContent;
        }
        if (content.length == 0) return;
        message.channel.send(content);
    }

    /**
     * Levenshtein Distance with some simple modifications for endpoint & input
     * @param endpoint
     * @param input
     */
    private calculateDistance(endpoint: string, input: string): number {
        endpoint = endpoint.replace(new RegExp("-", "g"), " ");
        input = input.replace(new RegExp("-", "g"), " ");
        return levenshteinDistance(endpoint, input);
    }

    /**
     *
     * @param endpoint
     * @param compareString
     * @returns minimum distance between endpoint/endpoint synonym and compare string
     */
    private calculateEndpointAndSynonymsDist(endpoint: string, argsString: string): number {
        const endpointComponents = endpoint.split("-");
        const version = endpointComponents[endpointComponents.length - 1];
        let compareString = argsString;
        if (!argsString.endsWith(version)) {
            compareString = argsString + "-" + version;
        }

        let dist = this.calculateDistance(endpoint, compareString);

        if (endpoint.startsWith("lol")) {
            const aliasDist = this.calculateDistance(endpoint.replace("lol", ""), compareString);
            dist = Math.min(dist, aliasDist);
        }

        // check for manually defined aliases
        if (!this.aliases || !this.aliases[endpoint]) {
            return dist;
        }

        for (const alias of this.aliases[endpoint]) {
            const aliasDist = this.calculateDistance(alias + "-" + version, compareString);
            dist = Math.min(dist, aliasDist);
        }
        return dist;
    }

    private async updateEndpoints() {
        try {
            const response = await fetch(`http://www.mingweisamuel.com/riotapi-schema/openapi-3.0.0.json`, {
                method: "GET",
                headers: {
                    "Accept": "application/json",
                    "Content-Type": "application/json",
                },
            });

            if (response.status !== 200) {
                console.error("HTTP Error trying to get schema: " + response.status);
                return;
            }

            const schema = await response.json() as {paths: []};
            const paths = schema.paths;

            const endpointSet = new Set<EndpointName>();

            for (const path in paths) {
                const endpointName = paths[path]["x-endpoint"]; // match-v4
                endpointSet.add(endpointName);
            }

            this.endpoints.lastUpdate = new Date();
            // we have to create a copy of the set because the file backed object proxy does not serialize sets properly
            this.endpoints.endpoints = new Array(endpointSet.size);
            {
                let i = 0;
                for (const endpoint of endpointSet) {
                    this.endpoints.endpoints[i] = endpoint;
                    i++;
                }
            }
            console.log("Updated endpoints!", this.endpoints.endpoints);
        } catch (e) {
            console.error("Schema fetch error: " + e.message);
        }

        if (this.timeOut) {
            clearTimeout(this.timeOut);
            this.timeOut = null;
        }

        this.timeOut = setTimeout(this.updateEndpoints.bind(this), this.timeOutDuration);
    }
}
