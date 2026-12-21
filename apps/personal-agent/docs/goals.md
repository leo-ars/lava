# Objectifs autonomes de Lava

## Ce que l’utilisateur peut déléguer

> Lava, je veux partir trois jours à Medellín le mois prochain pour moins de 500 dollars. Trouve-moi les meilleures options et surveille les prix pendant une semaine.

Lava enregistre la demande et annonce trois recherches publiques sur les vols, les hébergements et les séjours. « Depuis Paris » précise le point de départ pour les vols. « Finalement, sous 420 dollars » modifie le plafond du suivi quand Lava peut identifier la recherche active concernée. Les résultats indiquent leur source. Un prix isolé ne garantit ni le coût du séjour complet, ni la disponibilité aux dates souhaitées.

La commande `/goals` ouvre la liste des objectifs. On peut voir les pistes, exporter les résultats, suspendre la veille ou l’arrêter. La Mini App reste accessible à la demande avec `/panel`. Les rappels et les routines simples restent dans `/alarms` et `/missions`.

## Passer d’une recherche à une autre

Après une recherche de voyage à Medellín puis une recherche d’appartement à Panama City, « Alors ? » affiche le suivi de Panama en premier et résume les autres objectifs ouverts. « Non mais les apparts » cible uniquement les logements. Quand deux recherches de logement correspondent, Lava propose un bouton par dossier. Une notification automatique ne change jamais la sélection.

Le Durable Object conserve l’identifiant du dernier suivi sélectionné par l’utilisateur pendant 24 h au maximum pour les relances implicites. En l’absence de sélection récente, une demande générale affiche le bilan. Le moteur lit les résultats, les erreurs et la prochaine vérification directement dans le suivi. Les boutons d’export apparaissent dès qu’il y a des résultats. Pour une question de comparaison reconnue, le modèle reçoit la question et au plus huit options du seul dossier sélectionné, sans accès aux outils.

La fonction Répondre de Telegram permet aussi de viser un ancien message de recherche lié au dossier. Le pont garde pendant 48 h une correspondance entre identifiants, propre au chat et à sa version de connexion. Il ignore le contenu cité. Une correction explicite du sujet prime sur la sélection précédente. Une réponse à un message sans lien connu ne peut pas modifier implicitement le budget du dernier dossier.

Chaque voyage garde sa propre recherche de vols. Pendant les 15 premières minutes, une ville seule peut préciser le départ du voyage courant. En cas de doute, répondre directement au message du voyage permet de cibler le bon trajet tant que le lien est valide et que la recherche reste active.

## Conception et références

- [Muse décrit son expérience](https://muse.ai/blog/how-we-designed-muse) de suivi des objectifs, d’interruptions, de tâches simultanées, d’interface à la demande et de journal d’activité. [Sa présentation de la sécurité](https://muse.ai/blog/security-and-safety-for-ai-agents-our-approach-with-muse) éclaire le rôle des confirmations.
- [Instinct](https://instinct.com/) présente le suivi des vols et des changements qui peuvent affecter la suite d’un voyage. Lava signale les changements observés sur une page publique. Une réservation ou son déplacement nécessite une décision distincte.
- Les [exemples publics de Twin](https://twin.so/ideas/) ont inspiré les cas de comparaison de produits, de recherche de logement et de planification de week-end.

Ces sources décrivent les produits côté utilisateur. Les choix ci-dessous sont propres à Lava. Le code interne des autres assistants reste inconnu.

## P0

### 1. Objectifs persistants

Le pont Telegram résout l’identité avant tout accès. Les commandes courantes passent par `src/goals/commands.ts`. Pour les autres demandes, `src/agents/goal-tools.ts` expose au modèle `start_goal`, `list_goals` et `update_goal` selon le contexte. Les documents, messages transférés et tâches planifiées ne disposent pas de ces outils.

`plan.ts` extrait les critères et génère au plus cinq sources. Les requêtes du modèle utilisent des termes du message courant. Les plans déterministes peuvent ajouter un petit vocabulaire de recherche fixe. Les URL de suivi doivent figurer dans la demande, en HTTPS, sans identifiants, paramètres ni fragment. Les liens manquants et la ville d’un restaurant peuvent arriver au tour suivant. Cette attente expire après 15 minutes et une interruption change le contexte.

Le Durable Object de la conversation conserve les plans dans `lava_goals`. La clé regroupe requêtes normalisées et triées, mode, taille, montant, devise, cadence et durée. Une répétition retrouve l’objectif actif, en pause ou terminé récemment. Le plafond est de huit objectifs ouverts et vingt objectifs conservés. Les plus anciens objectifs clos sans notification en attente sortent de la liste en premier. `/export confirm` inclut les objectifs et le journal. L’effacement utilise le mécanisme de destruction de Flue.

### 2. Parallélisme et reprise

```mermaid
flowchart LR
  A[Message privé] --> B[Validation et dédoublonnage]
  B --> C[(SQLite de la conversation)]
  C --> D[Réveil Agents SDK]
  D --> E[Vols]
  D --> F[Hébergements]
  D --> G[Séjours]
  E --> H[Résultats par source]
  F --> H
  G --> H
  H --> I[Classement et comparaison]
  I --> J[Envoi si pertinent]
  I --> K[Prochaine échéance ou fin]
```

- Une demande peut contenir jusqu’à trois objectifs séparés. Chaque objectif est programmé indépendamment. Le traitement utilise le [planificateur Agents SDK](https://developers.cloudflare.com/agents/runtime/execution/schedule-tasks/) partagé avec les rappels.
- Au réveil, le moteur vérifie l’échéance, écrit un identifiant d’exécution et programme un réveil de secours à deux minutes avant les appels réseau. Des groupes de trois lectures au maximum s’exécutent en parallèle pour un objectif. Une source terminée est enregistrée immédiatement.
- Un échec transitoire déclenche une reprise après deux puis quatre minutes. Après trois essais, la source attend la cadence suivante ou la fin du passage unique. Un quota épuisé reporte la lecture au prochain jour UTC dans la limite de l’horizon. Une recherche ponctuelle dispose d’une heure pour finir.
- Une pause, une modification ou un arrêt invalide l’exécution en cours. Le retour tardif d’une requête est ignoré. Une lecture déjà lancée peut avoir consommé du quota. Une interruption avant l’enregistrement peut nécessiter une nouvelle lecture publique.
- Une notification en attente conserve son identifiant. Le pont Telegram déduplique les réceptions pendant deux jours. Une livraison externe ambiguë ne fait pas l’objet d’un renvoi aveugle. Le moteur ne remplit aucun formulaire et ne passe aucune commande.

### 3. Proactivité contextuelle

Une annonce de voyage peut déclencher une proposition avec deux boutons. Une acceptation crée le plan à partir de la destination et de la période. Les accompagnants restent hors des recherches. Le délai est de sept jours entre propositions et de trente jours après un refus. Les réglages permettent de couper les suggestions. Les points quotidiens sur les tâches en attente utilisent les rappels et les tâches locales. Le mode silencieux utilise le fuseau du compte.

### 4. Capacité de la démo publique

Le compteur par compte est réservé avant le contrôle partagé dans `PublicModelBudget`. Les limites historiques restent à 100 appels IA, 10 requêtes web et 10 sessions de navigateur par jour UTC pour le groupe public. Un compte dispose de quatre appels web. Un cinquième peut terminer un comparatif de cinq sources, sous réserve du budget partagé. Les seuils de 70 % et 90 % réduisent la part d’un compte déjà actif pour réserver des places aux autres.

`PUBLIC_DAILY_BUDGET_CENTS` configure un budget **estimé** pour les opérations publiques suivies. Valeur par défaut de 175 centimes USD. Les pondérations sont définies dans `src/capacity.ts`. Il ne s’agit pas d’une limite de facturation Cloudflare. Les appels du propriétaire, le stockage et le coût réel des fournisseurs restent à surveiller séparément. Une cadence de deux heures demande douze vérifications par jour et dépasse donc la capacité quotidienne d’un invité. La démo indique les sources limitées.

## P1

### 5. Surveillance multi-sources

Les veilles ont une cadence par défaut de 24 heures, un horizon par défaut de sept jours et un maximum de trente jours. `signals.ts` normalise les URL, retire les paramètres de suivi connus, détecte les prix ambigus, vérifie les devises, rapproche taille et stock sur la même ligne et compare les passages contractuels. Les changements d’horaires, de porte ou de prix sont observés sur les pages de vol. L’état des résultats, les favoris et les exclusions pilotent le classement. La proximité de la mer reste un critère textuel de recherche. Les règles lexicales peuvent manquer une variante, une page dynamique ou une clause juridique. Une page inaccessible entraîne une indication de lecture partielle.

### 6. Documents privés

`documents.ts` construit les rapports de comparaison ou transforme une réponse demandée en PDF, CSV ou XLSX. Le PDF utilise une police standard et un encodage latin. Les symboles non représentables sont remplacés. Le CSV neutralise les cellules pouvant lancer une formule et le classeur encode les cellules en texte. Le pont envoie le fichier protégé et tente de conserver une copie privée sous le préfixe R2 du compte. Le plafond partagé est de vingt fichiers et la rétention de trente jours. `/files`, `/download ID` et `/deletefile ID` donnent accès aux rapports. L’envoi peut aboutir même si le stockage est plein.

### 7. Mémoire évolutive

Les faits explicites restent modifiables et peuvent expirer. Une préférence identifiée par thème remplace la précédente, par exemple un choix de transport. La recherche combine texte, similarité et un rapprochement sur les noms communs à deux notes. Les liens sont recalculés après suppression ou expiration. Les nouvelles photos ont des mots-clés hachés par compte dans les métadonnées R2 si la mémoire est activée. Un résultat unique permet de relire la photo en mode lecture seule. Les photos antérieures à cette version ne sont pas réindexées. Aucun son n’est conservé.

### 8. Interface à la demande

La Mini App vérifie la signature Telegram et la fraîcheur du lancement. L’onglet Objectifs montre les pistes, le dernier passage et les détails par option. Un favori remonte dans le classement. Une option masquée sort des alertes et des exports et peut être réaffichée. Les textes des sites sont affichés comme données, sans insertion de HTML. Les commandes envoyées par les boutons Telegram restent attachées au message et au compte.

### 9. Journal et permissions

`/activity` présente les quinze derniers événements du journal local, plafonné à cent entrées. Ce journal couvre notamment créations et contrôles d’objectifs, changements de réglages et demandes de validation. Les événements ne contiennent ni texte de page ni secret. Le panneau peut suspendre tous les objectifs autonomes. Les autoriser de nouveau exige une reprise manuelle de chaque objectif. Les rappels, routines et validations de navigateur conservent leurs propres contrôles. Un arrêt empêche les exécutions futures. Il ne peut pas annuler un envoi déjà effectué.

## Vérification

| Suite                                               | Comportements observés                                                                                                                                                                                                                           |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `tests/goals.test.ts`                               | Medellín, appartement à Panama City, Japon avec consentement, assurances, restaurant interrompu par le rappel de Paul, cinq appartements, MacBook reconditionné, taille M, vol, conditions générales, perte d’accusé, échéance, arrêt et reprise |
| `tests/goal-support.test.ts`                        | Changement de préférence, liens entre notes, expiration logique, seuils de capacité, fichiers et validation des décisions du panneau                                                                                                             |
| `tests/media.test.ts`                               | Restaurant italien photographié quatre semaines plus tôt, confusion entre comptes, expiration, téléchargement et effacement                                                                                                                      |
| `tests/usage.test.ts` et `tests/work-edits.test.ts` | Réservations concurrentes, cinq sources, point quotidien, changements d’horaire, confirmations                                                                                                                                                   |
| [Évaluation Cloudflare](../tests/live/README.md)    | 36 dialogues synthétiques, 45 tours et une vérification du réveil réel avec résultats web simulés                                                                                                                                                |

Depuis la racine du dépôt, exécuter `pnpm turbo run check-types test build deploy:check --filter=personal-agent` puis `pnpm --filter=personal-agent run build:public`. La suite distante consomme du quota Workers AI et doit utiliser des espaces de stockage isolés. Elle ne nécessite aucun jeton Telegram.
